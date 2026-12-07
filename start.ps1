param([int]$Port = 8899)

$ErrorActionPreference = "Stop"
$root = Split-Path -Parent $MyInvocation.MyCommand.Path
$listening = Get-NetTCPConnection -LocalPort $Port -State Listen -ErrorAction SilentlyContinue
if (-not $listening) {
  Start-Process `
    -FilePath (Get-Command node).Source `
    -ArgumentList @("server.mjs", "$Port") `
    -WorkingDirectory $root `
    -WindowStyle Hidden
  for ($attempt = 0; $attempt -lt 30; $attempt += 1) {
    Start-Sleep -Milliseconds 200
    if (Get-NetTCPConnection -LocalPort $Port -State Listen -ErrorAction SilentlyContinue) {
      break
    }
  }
}

Start-Process "http://127.0.0.1:$Port/app.html"
