// Opens a Kakao authorize URL in ASWebAuthenticationSession, the way the desktop app does
// (crates/openpickle-desktop/macos/asweb.m), and prints the callback URL on stdout.
// The session catches the kakao<id>:// redirect itself, so it does not depend on which app
// LaunchServices has registered for that scheme. Exit codes: 0 callback printed, 1 failure,
// 2 usage, 3 the user closed or cancelled the sign-in.
#import <AppKit/AppKit.h>
#import <AuthenticationServices/AuthenticationServices.h>
#include <stdio.h>
#include <stdlib.h>

@interface OpenPickleCliAnchor : NSObject <ASWebAuthenticationPresentationContextProviding>
@property(nonatomic, strong) NSWindow *window;
@end
@implementation OpenPickleCliAnchor
- (ASPresentationAnchor)presentationAnchorForWebAuthenticationSession:(ASWebAuthenticationSession *)session {
  (void)session;
  return self.window;
}
@end

static ASWebAuthenticationSession *g_session = nil;
static OpenPickleCliAnchor *g_anchor = nil;

int main(int argc, const char **argv) {
  @autoreleasepool {
    if (argc != 3) {
      fprintf(stderr, "usage: kakao-auth <authorize-url> <callback-scheme>\n");
      return 2;
    }
    NSURL *url = [NSURL URLWithString:[NSString stringWithUTF8String:argv[1]]];
    NSString *scheme = [NSString stringWithUTF8String:argv[2]];
    if (!url || scheme.length == 0) return 2;

    [NSApplication sharedApplication];
    [NSApp setActivationPolicy:NSApplicationActivationPolicyRegular];
    g_anchor = [OpenPickleCliAnchor new];
    g_anchor.window = [[NSWindow alloc] initWithContentRect:NSMakeRect(0, 0, 420, 80)
                                                  styleMask:NSWindowStyleMaskTitled
                                                    backing:NSBackingStoreBuffered
                                                      defer:NO];
    g_anchor.window.title = @"OpenPickle CLI - Kakao sign-in";
    [g_anchor.window center];
    [g_anchor.window makeKeyAndOrderFront:nil];

    dispatch_async(dispatch_get_main_queue(), ^{
      [NSApp activateIgnoringOtherApps:YES];
      g_session = [[ASWebAuthenticationSession alloc]
          initWithURL:url
          callbackURLScheme:scheme
          completionHandler:^(NSURL *callbackURL, NSError *error) {
            if (callbackURL != nil) {
              printf("%s\n", callbackURL.absoluteString.UTF8String);
              fflush(stdout);
              exit(0);
            }
            if ([error.domain isEqualToString:ASWebAuthenticationSessionErrorDomain] &&
                error.code == ASWebAuthenticationSessionErrorCodeCanceledLogin) {
              fprintf(stderr, "cancelled\n");
              exit(3);
            }
            fprintf(stderr, "authentication failed: %s\n",
                    error.localizedDescription.UTF8String ?: "unknown error");
            exit(1);
          }];
      // Like the desktop app: reuse browser cookies so an existing Kakao login carries over.
      g_session.prefersEphemeralWebBrowserSession = NO;
      g_session.presentationContextProvider = g_anchor;
      if (![g_session start]) {
        fprintf(stderr, "could not start ASWebAuthenticationSession\n");
        exit(1);
      }
    });
    [NSApp run];
  }
  return 0;
}
