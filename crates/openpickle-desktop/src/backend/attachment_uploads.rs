//! An attachment batch belongs to one send and one login. Its future is polled by the
//! conversation loop; dropping it cannot publish a message or outlive the account.

use std::{collections::VecDeque, future::Future, pin::Pin, sync::Arc, time::Duration};

use futures::future::join_all;
use openpickle_api::{
    MessageContext, PickleClient, ReplyTo, SendMessageOptions, attachment::AttachmentFile,
};
use tokio::sync::oneshot;

pub(super) struct Outgoing {
    pub room_id: String,
    pub id: String,
    pub text: String,
    pub offer: Option<String>,
    pub reply_to: Option<Arc<ReplyTo>>,
}

impl Outgoing {
    pub async fn send(
        &self,
        client: &PickleClient,
        attachments: Vec<String>,
    ) -> openpickle_api::Result<()> {
        let options = SendMessageOptions {
            client_msg_id: Some(self.id.clone()),
            context: self.offer.clone().map(MessageContext::offer),
            reply_to: self.reply_to.as_deref().cloned(),
            attachments,
            ..Default::default()
        };
        client
            .send_message(&self.room_id, &self.text, options)
            .await
            .map(drop)
    }
}

type Prepared = Option<openpickle_api::Result<Vec<String>>>;

pub(super) struct Upload {
    pub message: Outgoing,
    cancel: Option<oneshot::Sender<()>>,
    pub canceled: Option<&'static str>,
    pub prepare: Pin<Box<dyn Future<Output = Prepared> + Send>>,
}

impl Upload {
    pub fn new(client: PickleClient, message: Outgoing, files: Vec<AttachmentFile>) -> Self {
        let (cancel, canceled) = oneshot::channel();
        Self {
            message,
            cancel: Some(cancel),
            canceled: None,
            prepare: Box::pin(prepare(client, files, canceled)),
        }
    }

    pub fn cancel(&mut self, reason: &'static str) {
        if let Some(cancel) = self.cancel.take() {
            self.canceled = Some(reason);
            let _ = cancel.send(());
        }
    }

    pub async fn stop(mut self) {
        self.cancel("Not sent. The account closed.");
        // Don't hold up sign-out on a server that can't acknowledge cleanup. No work is
        // detached, and no new account's credentials are used to clean up the old batch.
        let _ = tokio::time::timeout(Duration::from_secs(1), self.prepare).await;
    }
}

async fn prepare(
    client: PickleClient,
    files: Vec<AttachmentFile>,
    canceled: oneshot::Receiver<()>,
) -> Prepared {
    let mut pending = VecDeque::new();
    let result = tokio::select! {
        biased;
        _ = canceled => None,
        result = async {
            let mut references = Vec::with_capacity(files.len());
            for file in files {
                let id = uuid::Uuid::new_v4().to_string();
                let uploaded = client.upload_attachment(&file, &id).await?;
                // The server might accept a registration even if its response is lost.
                pending.push_back(id.clone());
                client.register_pending_attachment(&uploaded.reference, &id).await?;
                references.push(uploaded.reference);
            }
            while let Some(id) = pending.front() {
                client.release_pending_attachment(id).await?;
                pending.pop_front();
            }
            Ok(references)
        } => Some(result),
    };
    // A release that failed or was interrupted may also have succeeded remotely. Try it
    // and every remaining ID once without hiding the original error or sending a subset.
    join_all(
        pending
            .iter()
            .map(|id| client.release_pending_attachment(id)),
    )
    .await;
    result
}
