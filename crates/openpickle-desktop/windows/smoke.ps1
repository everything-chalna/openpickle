$ErrorActionPreference = "Stop"
Set-StrictMode -Version Latest

# Starts the packaged program as a user would, from the unpacked zip, and sees that it stays
# up and opens its window. A program that cannot start on Windows fails here, not on the
# computer of whoever downloaded it.

$root = (Resolve-Path (Join-Path $PSScriptRoot "..\..\..")).Path
$archive = Get-ChildItem (Join-Path $root "target\windows\*.zip") -File | Select-Object -First 1
if (-not $archive) {
    throw "no packaged zip in target\windows; run package.ps1 first"
}
$unpacked = Join-Path ([System.IO.Path]::GetTempPath()) "openpickle-smoke"
Remove-Item $unpacked -Recurse -Force -ErrorAction SilentlyContinue
Expand-Archive $archive.FullName $unpacked

$process = Start-Process (Join-Path $unpacked "OpenPickle.exe") -PassThru
try {
    $opened = $false
    $deadline = (Get-Date).AddSeconds(30)
    while (-not $opened -and (Get-Date) -lt $deadline) {
        Start-Sleep -Milliseconds 500
        $process.Refresh()
        if ($process.HasExited) {
            throw "OpenPickle.exe stopped with exit code $($process.ExitCode) right after it started"
        }
        $opened = $process.MainWindowHandle -ne [IntPtr]::Zero
    }
    if (-not $opened) {
        throw "OpenPickle.exe opened no window within 30 seconds"
    }
    Write-Output "OpenPickle.exe is running with the window '$($process.MainWindowTitle)'"

    # Kakao sends the browser to kakao...://oauth?code=.... Windows starts another OpenPickle.exe
    # with that link, which must hand it to the window above and exit 0. The registration
    # mirrors what the app writes when Kakao sign-in starts.
    $scheme = "kakao41aae57a320049f89503212f8452b399"
    $key = "HKCU:\Software\Classes\$scheme"
    New-Item "$key\shell\open\command" -Force | Out-Null
    Set-ItemProperty $key -Name "(default)" -Value "URL:OpenPickle Kakao sign-in"
    Set-ItemProperty $key -Name "URL Protocol" -Value ""
    Set-ItemProperty "$key\shell\open\command" -Name "(default)" -Value "`"$($process.Path)`" `"%1`""
    $stops = "openpickle-callback-launch"
    Register-CimIndicationEvent -SourceIdentifier $stops -Query "SELECT * FROM Win32_ProcessStopTrace WHERE ProcessName = 'OpenPickle.exe' AND ProcessID <> $($process.Id)"
    try {
        cmd /c start "" "$scheme`://oauth?code=smoke"
        $stopped = Wait-Event -SourceIdentifier $stops -Timeout 30
        if (-not $stopped) {
            throw "Windows started no OpenPickle.exe for the Kakao callback link within 30 seconds"
        }
        $exit = $stopped.SourceEventArgs.NewEvent.ExitStatus
        if ($exit -ne 0) {
            throw "the OpenPickle.exe started for the Kakao callback link exited with $exit instead of handing it over"
        }
        $process.Refresh()
        if ($process.HasExited) {
            throw "OpenPickle.exe stopped with exit code $($process.ExitCode) after the Kakao callback link"
        }
        Write-Output "The running OpenPickle.exe took the Kakao callback link from the launch Windows started"
    }
    finally {
        Unregister-Event -SourceIdentifier $stops -ErrorAction SilentlyContinue
        Remove-Item $key -Recurse -Force -ErrorAction SilentlyContinue
    }
}
finally {
    if (-not $process.HasExited) {
        Stop-Process -Id $process.Id -Force
    }
}
