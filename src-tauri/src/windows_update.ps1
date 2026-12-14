$ErrorActionPreference = 'Stop'
$stage = $env:QDL_UPDATE_STAGE
$installer = $env:QDL_UPDATE_SETUP
$app = $env:QDL_UPDATE_APP
$previousPid = [int]$env:QDL_UPDATE_PARENT
$portable = $env:QDL_UPDATE_KIND -eq 'portable'
if ((Split-Path $installer) -ne $stage -or (Split-Path $stage -Leaf) -notlike 'qdl-update-*') {
    exit 1
}
if ($portable -and (Split-Path $stage) -ne (Split-Path $app)) { exit 1 }

$backup = Join-Path $stage 'previous.exe'
$replaced = $false
$keepStage = $false
$closed = $false
$started = $null
try {
    $previous = Get-Process -Id $previousPid -ErrorAction SilentlyContinue
    if ($previous -and !$previous.WaitForExit(30000)) {
        throw 'The previous application has not closed.'
    }
    $closed = $true
    if ($portable) {
        Add-Type -AssemblyName System.IO.Compression.FileSystem
        $archive = [IO.Compression.ZipFile]::OpenRead($installer)
        $next = Join-Path $stage 'next.exe'
        try {
            # The release contains one app executable and an optional readme.
            # Write to the fixed staging path, independent of the ZIP entry's path.
            $entries = @($archive.Entries | Where-Object { $_.FullName -match '^(?:[^/\\]+/)?[^/\\]+\.exe$' })
            if ($entries.Count -ne 1 -or $entries[0].Length -lt 1 -or $entries[0].Length -gt 512MB) {
                throw 'Invalid portable release archive.'
            }
            [IO.Compression.ZipFileExtensions]::ExtractToFile($entries[0], $next)
        } finally {
            $archive.Dispose()
        }
        Move-Item -LiteralPath $app -Destination $backup
        Move-Item -LiteralPath $next -Destination $app
        $replaced = $true
    } else {
        $installDirectory = Split-Path $app
        $setup = Start-Process -FilePath $installer -ArgumentList "/S /D=$installDirectory" -Wait -PassThru
        if ($setup.ExitCode -ne 0) { throw "The installer exited with $($setup.ExitCode)." }
    }

    $env:QDL_REPLACEMENT_STAGE = $stage
    try {
        $started = Start-Process -FilePath $app -WorkingDirectory (Split-Path $app) -PassThru
    } finally {
        Remove-Item Env:QDL_REPLACEMENT_STAGE -ErrorAction SilentlyContinue
    }
    $ready = Join-Path $stage 'ready'
    for ($attempt = 0; $attempt -lt 45; $attempt++) {
        if ($started.HasExited) { break }
        if (Test-Path -LiteralPath $ready -PathType Leaf) {
            $readyPid = ''
            try { $readyPid = [IO.File]::ReadAllText($ready).Trim() } catch { $readyPid = '' }
            if ($readyPid -eq [string]$started.Id) {
                Start-Sleep -Seconds 2
                if (!$started.HasExited) { exit 0 }
                break
            }
        }
        Start-Sleep -Seconds 1
    }
    throw 'The updated application did not finish starting.'
} catch {
    [Console]::Error.WriteLine($_.Exception.Message)
    $status = 'failed'
    if ($portable -and (Test-Path -LiteralPath $backup -PathType Leaf)) {
        $keepStage = $true
        if ($started -and !$started.HasExited) {
            $started.Kill()
            if (!$started.WaitForExit(5000)) { exit 1 }
        }
        $moveWithRetry = {
            param([string]$src, [string]$dst)
            for ($i = 0; $i -lt 10; $i++) {
                try {
                    Move-Item -LiteralPath $src -Destination $dst -Force
                    return $true
                } catch {
                    Start-Sleep -Milliseconds 250
                }
            }
            return $false
        }
        if ($replaced -and (Test-Path -LiteralPath $app -PathType Leaf)) {
            if (-not (& $moveWithRetry $app (Join-Path $stage 'failed.exe'))) { exit 1 }
        }
        if (-not (& $moveWithRetry $backup $app)) { exit 1 }
        $keepStage = $false
        $status = 'restored'
    } elseif ($started -and !$started.HasExited) {
        # Setup mode timed out before $ready was written: do not delete $stage while a partial boot holds it,
        # or avoid reporting false failure while healthy installer-launched app is running.
        $keepStage = $true
    }
    if ($closed) {
        # Report before relaunch so the previous version can show the result.
        $result = Join-Path $stage 'result'
        try {
            [IO.File]::WriteAllText($result, $status)
            Move-Item -LiteralPath $result -Destination $env:QDL_UPDATE_STATUS -Force
        } catch {
            # A result notice must not block the application from reopening.
        }
        if ((!$started -or $started.HasExited) -and (Test-Path -LiteralPath $app -PathType Leaf)) {
            Start-Process -FilePath $app -WorkingDirectory (Split-Path $app)
        }
    }
    exit 1
} finally {
    if (!$keepStage) {
        Remove-Item -LiteralPath $stage -Recurse -Force -ErrorAction SilentlyContinue
    }
}
