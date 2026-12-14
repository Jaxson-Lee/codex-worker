param(
    [ValidateSet('vscode', 'antigravity', 'cursor', 'all')]
    [string]$Target = 'vscode'
)
$ErrorActionPreference = 'Stop'
$editors = if ($Target -eq 'all') { 'vscode', 'antigravity', 'cursor' } else { $Target.ToLowerInvariant() }
foreach ($editor in $editors) {
    $directory = Join-Path $HOME ".$editor/extensions"
    New-Item -ItemType Directory -Path $directory -Force | Out-Null
    $link = Join-Path $directory 'jaxson-lee.codex-worker-monitor-1.2.0'
    $existing = Get-Item -LiteralPath $link -Force -ErrorAction SilentlyContinue
    if ($existing) {
        if ($existing.LinkType -eq 'Junction' -and ($existing.Target -contains $PSScriptRoot)) { continue }
        throw "Destination already exists: $link"
    }
    New-Item -ItemType Junction -Path $link -Target $PSScriptRoot | Out-Null
    Write-Output "$link -> $PSScriptRoot"
}
