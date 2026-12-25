$ErrorActionPreference = 'Stop'
try {
  $relayNodePath = Join-Path $env:USERPROFILE '.cache\codex-runtimes\codex-primary-runtime\dependencies\node\bin\node.exe'
  if (-not (Test-Path -LiteralPath $relayNodePath)) {
    $relayNodePath = (Get-Command node.exe -ErrorAction Stop).Source
  }
  & $relayNodePath (Join-Path $PSScriptRoot 'launch.mjs')
  if ($LASTEXITCODE -ne 0) { throw 'Relay launch failed.' }
} catch {
  Add-Type -AssemblyName PresentationFramework
  [System.Windows.MessageBox]::Show('Relay could not start. Please check runtime\launch-error.log or runtime\service-error.log.', 'Novel Message Relay') | Out-Null
  exit 1
}
