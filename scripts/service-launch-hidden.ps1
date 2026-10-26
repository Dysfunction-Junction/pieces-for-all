# Hidden-window launcher for the PiecesForAllGateway scheduled task.
#
# Why this exists: the task previously ran `cmd.exe /c npm.cmd start` directly,
# which flashes a visible console window at every logon/boot trigger. This
# wrapper runs as the task's action instead, with its own window hidden, and
# launches the real server via node + tsx directly (bypassing npm/cmd entirely)
# so no console window is created at any point in the chain.

$ErrorActionPreference = 'Continue'

$RepoRoot = Split-Path -Parent $PSScriptRoot
$LogFile  = Join-Path $env:LOCALAPPDATA 'pieces-for-all-gateway.log'
$NodeExe  = Join-Path $env:ProgramFiles 'nodejs\node.exe'
$TsxCli   = Join-Path $RepoRoot 'node_modules\tsx\dist\cli.mjs'
$Server   = Join-Path $RepoRoot 'src\server.ts'

function Log($msg) {
    try { "$(Get-Date -Format o)  $msg" | Out-File -FilePath $LogFile -Append -Encoding utf8 } catch {}
}

Log "=== service-launch-hidden starting (pid $PID) ==="

foreach ($p in @($NodeExe, $TsxCli, $Server)) {
    if (-not (Test-Path $p)) { Log "FATAL: missing $p"; exit 1 }
}

Set-Location $RepoRoot

$psi = New-Object System.Diagnostics.ProcessStartInfo
$psi.FileName = $NodeExe
$psi.Arguments = "`"$TsxCli`" `"$Server`""
$psi.WorkingDirectory = $RepoRoot
$psi.UseShellExecute = $false
$psi.CreateNoWindow = $true
$psi.RedirectStandardOutput = $true
$psi.RedirectStandardError = $true

$proc = [System.Diagnostics.Process]::Start($psi)

$proc.StandardOutput.ReadToEndAsync() | Out-Null
Register-ObjectEvent -InputObject $proc -EventName Exited -Action { } | Out-Null

while (-not $proc.HasExited) {
    if ($proc.StandardOutput.Peek() -ge 0) {
        $line = $proc.StandardOutput.ReadLine()
        if ($line) { $line | Out-File -FilePath $LogFile -Append -Encoding utf8 }
    }
    if ($proc.StandardError.Peek() -ge 0) {
        $line = $proc.StandardError.ReadLine()
        if ($line) { $line | Out-File -FilePath $LogFile -Append -Encoding utf8 }
    }
    Start-Sleep -Milliseconds 200
}

Log "=== process exited with code $($proc.ExitCode) ==="
exit $proc.ExitCode
