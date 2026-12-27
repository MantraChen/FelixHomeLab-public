#Requires -Version 7.2
[CmdletBinding(DefaultParameterSetName = 'VMware')]
param(
    [Parameter(Mandatory)]
    [ValidatePattern('\A[0-9]{8}T[0-9]{6}Z\z')]
    [string]$Stamp,
    [Parameter(Mandatory, ParameterSetName = 'WSL')]
    [string]$Distribution,
    [Parameter(Mandatory, ParameterSetName = 'VMware')]
    [ipaddress]$GuestHost,
    [Parameter(Mandatory, ParameterSetName = 'VMware')]
    [ValidatePattern('\A[a-z_][a-z0-9_-]*\z')]
    [string]$GuestUser,
    [Parameter(ParameterSetName = 'VMware')]
    [ValidateRange(1, 65535)]
    [int]$GuestPort = 22,
    [Parameter(ParameterSetName = 'VMware')]
    [string]$GuestKnownHostsFile,
    [Parameter(ParameterSetName = 'VMware')]
    [string]$GuestIdentityFile,
    [Parameter(Mandatory, ParameterSetName = 'VMware')]
    [ValidatePattern('\A/[a-zA-Z0-9_./-]+\z')]
    [string]$GuestRepository,
    [Parameter(Mandatory, ParameterSetName = 'VMware')]
    [ValidatePattern('\A/[a-zA-Z0-9_./-]+\z')]
    [string]$GuestBackupDirectory,
    [string]$BackupDirectory = $(if ($env:HOMELAB_BACKUP_DIR) { $env:HOMELAB_BACKUP_DIR } else { 'C:\Backups\homelab' }),
    [string]$RecoveryDirectory = (Join-Path $env:LOCALAPPDATA 'X99Backup/recovery'),
    [string]$RecoveryKeyName = 'X99 Backup Recovery',
    [switch]$Preflight,
    [ValidatePattern('\A(?:[a-zA-Z0-9./:_-]+@)?sha256:[a-f0-9]{64}\z')]
    [string]$PostgresImage = 'postgres:18.7-bookworm@sha256:1757c628698dd1ca67ff7a5fc386bfd91040afc62a45484c346c788b0cbe5402'
)

$ErrorActionPreference = 'Stop'
$elapsed = [Diagnostics.Stopwatch]::StartNew()
$folder = Join-Path $BackupDirectory "x99-$Stamp"
$archive = Get-Item -LiteralPath (Join-Path $folder "$Stamp.tar.gz.gpg")
$receipt = Get-Content -Raw -LiteralPath (Join-Path $folder 'verification.json') | ConvertFrom-Json
$sha = (Get-FileHash -Algorithm SHA256 -LiteralPath $archive.FullName).Hash.ToLowerInvariant()
if ($archive -isnot [IO.FileInfo] -or ($archive.Attributes -band [IO.FileAttributes]::ReparsePoint) -or
    $receipt.archive -cne $archive.Name -or $receipt.bytes -ne $archive.Length -or $receipt.sha256 -ine $sha) {
    throw 'The selected Windows archive does not match its local verification receipt.'
}

function ConvertTo-GuestPath([string]$Path) {
    $guestPath = & wsl.exe --distribution $Distribution --exec wslpath -a -u $Path
    if ($LASTEXITCODE -ne 0 -or $guestPath -isnot [string] -or !$guestPath.StartsWith('/')) {
        throw 'The restore guest cannot map a required file.'
    }
    return $guestPath
}

function Invoke-Guest([string[]]$GuestArguments, [byte[]]$InputBytes) {
    $start = [Diagnostics.ProcessStartInfo]::new($executable)
    $start.UseShellExecute = $false
    $start.RedirectStandardInput = $true
    $start.StandardInputEncoding = [Text.UTF8Encoding]::new($false)
    $start.RedirectStandardOutput = $true
    foreach ($argument in $GuestArguments) {
        $start.ArgumentList.Add($argument)
    }
    $process = [Diagnostics.Process]::Start($start)
    try {
        if ($InputBytes) {
            $process.StandardInput.BaseStream.Write($InputBytes, 0, $InputBytes.Length)
        }
        $process.StandardInput.Close()
        $summary = $process.StandardOutput.ReadToEnd()
        $process.WaitForExit()
        if ($process.ExitCode -ne 0) { throw 'The isolated guest check did not pass.' }
        return $summary
    } finally {
        $process.Dispose()
    }
}

$localSources = @('cold-restore.py', 'backup-x99-sqlite.py', 'collect-x99-production.py') | ForEach-Object {
    Join-Path $PSScriptRoot $_
}
if ($PSCmdlet.ParameterSetName -eq 'WSL') {
    $guestSources = @($localSources | ForEach-Object { ConvertTo-GuestPath $_ })
    $guestArchive = ConvertTo-GuestPath $archive.FullName
    $executable = 'wsl.exe'
    $guestConnection = @('--distribution', $Distribution, '--user', 'root', '--exec')
    $hashArguments = $guestConnection + @('sha256sum', '--') + $guestSources
    $arguments = $guestConnection + @('python3', $guestSources[0],
        '--archive', $guestArchive, '--sha256', $sha, '--postgres-image', $PostgresImage)
} else {
    $octets = $GuestHost.GetAddressBytes()
    if ($octets.Length -ne 4 -or -not ($octets[0] -in 10, 127 -or
        ($octets[0] -eq 172 -and $octets[1] -ge 16 -and $octets[1] -le 31) -or
        ($octets[0] -eq 192 -and $octets[1] -eq 168))) {
        throw 'Use the private VMware host-only IPv4 address or a loopback SSH forward.'
    }
    $guestSourceDirectory = $GuestRepository.TrimEnd('/') + '/infra/backup'
    $guestSources = @($localSources | ForEach-Object { "$guestSourceDirectory/$([IO.Path]::GetFileName($_))" })
    $guestArchive = $GuestBackupDirectory.TrimEnd('/') + "/x99-$Stamp/$($archive.Name)"
    $executable = 'ssh.exe'
    $remote = "python3 $($guestSources[0]) --archive $guestArchive --sha256 $sha --postgres-image $PostgresImage"
    $guestConnection = @('-T', '-p', "$GuestPort", '-o', 'BatchMode=yes', '-o', 'StrictHostKeyChecking=yes',
        '-o', 'ConnectTimeout=10', '-o', 'ServerAliveInterval=15', '-o', 'ServerAliveCountMax=3')
    if ($GuestKnownHostsFile) {
        $guestConnection += @('-o', "UserKnownHostsFile=$((Get-Item -LiteralPath $GuestKnownHostsFile).FullName)")
    }
    if ($GuestIdentityFile) {
        $guestConnection += @('-o', 'IdentitiesOnly=yes', '-i', (Get-Item -LiteralPath $GuestIdentityFile).FullName)
    }
    $guestConnection += "$GuestUser@$GuestHost"
    $hashArguments = $guestConnection + "sha256sum -- $($guestSources -join ' ')"
    $arguments = $guestConnection + $remote
}

# Check the guest code against this Windows copy before providing any recovery material.
$expectedHashes = @($localSources | ForEach-Object { (Get-FileHash -Algorithm SHA256 -LiteralPath $_).Hash })
$guestHashes = @([regex]::Matches((Invoke-Guest $hashArguments), '(?im)^[a-f0-9]{64}(?= )') |
    ForEach-Object { $_.Value })
if (($expectedHashes -join ',') -ine ($guestHashes -join ',')) {
    throw 'The guest and Windows recovery scripts differ. Use the same package on both machines.'
}

$record = Join-Path $RecoveryDirectory "$Stamp.oaep"
$key = [Security.Cryptography.CngKey]::Open($RecoveryKeyName)
try {
    $rsa = [Security.Cryptography.RSACng]::new($key)
    try {
        $sealed = [IO.File]::ReadAllBytes($record)
        if ($rsa.KeySize -ne 8 * $sealed.Length) { throw 'The Windows recovery record has the wrong size.' }
        if ($Preflight) {
            if ($PSCmdlet.ParameterSetName -eq 'VMware') {
                $arguments = $guestConnection + "$remote --preflight"
            } else {
                $arguments += '--preflight'
            }
            $summary = Invoke-Guest $arguments
        } else {
            $passphrase = $rsa.Decrypt($sealed, [Security.Cryptography.RSAEncryptionPadding]::OaepSHA256)
            try {
                $summary = Invoke-Guest $arguments $passphrase
            } finally {
                [Array]::Clear($passphrase, 0, $passphrase.Length)
            }
        }
        $report = $summary | ConvertFrom-Json
        if ($report.stamp -cne $Stamp -or $report.sha256 -cne $sha -or
            ($Preflight -and $report.preflight -cne 'ready')) { throw 'Mismatched restore receipt.' }
        $report | Add-Member -NotePropertyName windows_elapsed_seconds -NotePropertyValue ([Math]::Round($elapsed.Elapsed.TotalSeconds, 1))
        $report | ConvertTo-Json -Depth 6
    } finally {
        $rsa.Dispose()
    }
} finally {
    $key.Dispose()
}
