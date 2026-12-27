[CmdletBinding()]
param(
    [switch]$Rehearse,
    [string]$ArchiveRoot = $(if ($env:HOMELAB_BACKUP_DIR) { $env:HOMELAB_BACKUP_DIR } else { 'C:\Backups\homelab' })
)
$ErrorActionPreference='Stop'
$dir=Join-Path $env:LOCALAPPDATA 'X99Guard'
$history=Join-Path $dir 'history'
[IO.Directory]::CreateDirectory($history) | Out-Null
$drill=Join-Path $dir 'verified.json'
if ($Rehearse) {
    $json=& (Join-Path $PSScriptRoot 'drill.ps1')
    if (!($json | ConvertFrom-Json).verifiedUTC) {throw 'Invalid rehearsal output'}
    $json | Set-Content "$drill.tmp" -Encoding ascii
    Move-Item -LiteralPath "$drill.tmp" -Destination $drill -Force
    $json
    return
}
$today=Get-Date -Format yyyy-MM-dd
$inventory=Join-Path $history "$today.inventory.json"
if (!(Test-Path $inventory)) {
    $snapshot=Get-Content (Join-Path $PSScriptRoot 'inventory.py') -Raw | ssh -o BatchMode=yes -o StrictHostKeyChecking=yes -o ConnectTimeout=8 x99 'python3 -IB -'
    if (!$LASTEXITCODE -and ($snapshot | ConvertFrom-Json).packages.Count -gt 0) {
        $snapshot | Set-Content $inventory -Encoding ascii
    }
}
$issues=@()
if (!(Test-Path $inventory)) {$issues+='inventory_missing'}
$data=$null
try {
    $line=ssh -o BatchMode=yes -o StrictHostKeyChecking=yes -o ConnectTimeout=8 -o ServerAliveInterval=10 -o ServerAliveCountMax=2 x99 'cat "$XDG_RUNTIME_DIR/x99-guard/status.json"'
    if ($LASTEXITCODE) {throw 'Unavailable'}
    $data=$line | ConvertFrom-Json
    if ([Math]::Abs([DateTimeOffset]::UtcNow.ToUnixTimeSeconds()-[long]$data.time) -gt 360) {$issues+='stale'}
    $issues+=@($data.issues)
} catch {$issues+='offline'}
if (!(Test-Path $drill) -or (Get-Item $drill).LastWriteTime -lt (Get-Date).AddDays(-9)) {$issues+='drill_overdue'}
$latest=Get-ChildItem -LiteralPath $ArchiveRoot -Directory -ErrorAction SilentlyContinue | Where-Object Name -Match '^x99-\d{8}T\d{6}Z$' | Sort-Object Name -Descending | Select-Object -First 1
if (!$latest -or $latest.Name.Substring(4) -lt [DateTime]::UtcNow.AddHours(-36).ToString("yyyyMMdd'T'HHmmss'Z'")) {$issues+='backup_overdue'}
$state=Join-Path $dir 'latest.json'
$previous=if (Test-Path $state) {Get-Content -Raw $state | ConvertFrom-Json}
$signature=($issues -join ',')+" | pending=$($data.values.pending) unc=$($data.values.uncorrectable) io=$($data.values.io) ext4=$($data.values.ext4) oom=$($data.values.oom)"
$changed=$previous.signature -ne $signature
$notify=$changed -or ($issues.Count -and [long]$previous.notified -lt [DateTimeOffset]::UtcNow.AddHours(-24).ToUnixTimeSeconds())
$last=[long]$previous.notified
if ($notify) {
    $title=if ($issues.Count) {'X99 - attention required'} else {'X99 - checks clear'}
    (New-Object -ComObject WScript.Shell).Popup($signature,12,$title,48) | Out-Null
    $last=[DateTimeOffset]::UtcNow.ToUnixTimeSeconds()
}
$record=[pscustomobject]@{observed=[DateTime]::UtcNow.ToString('o');notified=$last;signature=$signature;issues=$issues;metrics=$data.values;latency_ms=$data.latency_ms;backup=$latest.Name}
$json=$record | ConvertTo-Json -Compress
$json | Set-Content "$state.tmp" -Encoding ascii
Move-Item -LiteralPath "$state.tmp" -Destination $state -Force
$json | Add-Content (Join-Path $history ((Get-Date -Format yyyy-MM-dd)+'.jsonl')) -Encoding ascii
Get-ChildItem $history -File | Where-Object {$_.Name -match '^\d{4}-\d\d-\d\d\.(jsonl|inventory\.json)$' -and $_.LastWriteTime -lt (Get-Date).AddDays(-30)} | ForEach-Object {Remove-Item -LiteralPath $_.FullName}
$json
