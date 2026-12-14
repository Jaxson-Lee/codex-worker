param(
    [ValidateSet('vscode', 'antigravity', 'cursor', 'all')]
    [string]$Target = 'vscode'
)
$ErrorActionPreference = 'Stop'
$editors = if ($Target -eq 'all') { 'vscode', 'antigravity', 'cursor' } else { $Target.ToLowerInvariant() }
foreach ($editor in $editors) {
    $directory = Join-Path $HOME ".$editor/extensions"
    New-Item -ItemType Directory -Path $directory -Force | Out-Null
    $name = 'jaxsonlee1212.codex-worker-monitor'
    $link = Join-Path $directory $name
    $existing = Get-Item -LiteralPath $link -Force -ErrorAction SilentlyContinue
    if ($existing) {
        if ($existing.LinkType -notin 'Junction', 'SymbolicLink' -or
            $existing.Target -notcontains $PSScriptRoot) {
            throw "Destination already exists: $link"
        }
    } else {
        New-Item -ItemType Junction -Path $link -Target $PSScriptRoot | Out-Null
        Write-Output "$link -> $PSScriptRoot"
    }
    foreach ($pattern in "$name-*", 'jaxson-lee.codex-worker-monitor*') {
        foreach ($old in Get-ChildItem -LiteralPath $directory -Filter $pattern -Directory -Force) {
            if ($old.LinkType -in 'Junction', 'SymbolicLink' -and
                $old.Target -contains $PSScriptRoot) {
                $old.Delete()
            }
        }
    }
}
