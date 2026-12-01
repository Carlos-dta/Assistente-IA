$ErrorActionPreference = 'Stop'
$projectDir = $PSScriptRoot
$dataDir = Join-Path $projectDir 'data'
$stdoutLog = Join-Path $dataDir 'server.log'
$stderrLog = Join-Path $dataDir 'server-error.log'
$serverUrl = 'http://127.0.0.1:3000'
Add-Type -AssemblyName System.Windows.Forms

if (-not (Get-Command node.exe -ErrorAction SilentlyContinue)) {
    [System.Windows.Forms.MessageBox]::Show('Instale o Node.js para abrir o assistente.', 'Assistente de recrutamento') | Out-Null
    exit 1
}

New-Item -ItemType Directory -Path $dataDir -Force | Out-Null
$listener = Get-NetTCPConnection -LocalPort 3000 -State Listen -ErrorAction SilentlyContinue | Select-Object -First 1
if (-not $listener) {
    $nodePath = (Get-Command node.exe).Source
    Start-Process -FilePath $nodePath -ArgumentList 'server.mjs' -WorkingDirectory $projectDir -WindowStyle Hidden -RedirectStandardOutput $stdoutLog -RedirectStandardError $stderrLog | Out-Null
    for ($attempt = 0; $attempt -lt 30; $attempt++) {
        Start-Sleep -Milliseconds 500
        try {
            $response = Invoke-WebRequest -Uri $serverUrl -TimeoutSec 2 -UseBasicParsing
            if ($response.StatusCode -eq 200) { break }
        } catch { }
    }
}

try {
    Start-Process $serverUrl
} catch {
    [System.Windows.Forms.MessageBox]::Show("Não consegui abrir o navegador. Acesse $serverUrl", 'Assistente de recrutamento') | Out-Null
}
