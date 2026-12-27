function Publish-X99VerifiedArchive {
    [CmdletBinding()]
    param(
        [Parameter(Mandatory)] [IO.FileInfo]$Archive,
        [Parameter(Mandatory)] [long]$ExpectedBytes,
        [Parameter(Mandatory)] [string]$ExpectedHash,
        [Parameter(Mandatory)] [string]$DestinationPath
    )

    if ($Archive.Length -ne $ExpectedBytes) {
        throw 'The received archive size does not match the X99 receipt.'
    }
    $hash = (Get-FileHash -Algorithm SHA256 -LiteralPath $Archive.FullName -ErrorAction Stop).Hash
    if ($hash -ine $ExpectedHash) {
        throw 'The received archive SHA-256 does not match the X99 receipt.'
    }

    $receipt = [ordered]@{
        archive = $Archive.Name
        bytes = $ExpectedBytes
        sha256 = $hash.ToLowerInvariant()
        verifiedAtUtc = [DateTime]::UtcNow.ToString('o')
    }
    $receipt | ConvertTo-Json | Set-Content -LiteralPath (Join-Path $Archive.DirectoryName 'verification.json') -Encoding utf8 -ErrorAction Stop
    # The caller creates staging and destination on the same filesystem.
    [IO.Directory]::Move($Archive.DirectoryName, $DestinationPath)
    [pscustomobject](@{ path = Join-Path $DestinationPath $Archive.Name } + $receipt)
}

Export-ModuleMember -Function Publish-X99VerifiedArchive
