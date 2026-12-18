# sync-seat-shared.ps1 - copy the seat shared modules into each seat cloud function folder.
#
# Usage:
#   .\scripts\sync-seat-shared.ps1           # copy
#   .\scripts\sync-seat-shared.ps1 -Check    # verify only (exit 1 on drift)
#
# Boundary (plan section 0.4, X5): explicit whitelist, no wildcards, so we can never
# write into classroom-module function folders.
#
# NOTE: this file is intentionally ASCII-only. PowerShell 5.1 reads UTF-8-without-BOM
# as ANSI, which garbles non-ASCII text and can break parsing.

param(
    [switch]$Check
)

$ErrorActionPreference = 'Stop'

$SeatFunctions = @(
    'searchAvailableSeats',
    'getAreaSeats',
    'occupySeat',
    'cancelReservation',
    'getUserReservations',
    'initSeats',
    'clearSeats',
    'fixSeatMatrix',
    'importSeats',
    'dailySeatProgress',
    'expireReservations',
    'seatSeed',
    'seatSeedClean',
    'seatAudit',
    'seatRepair',
    'seatTestRunner'
)

$SharedFiles = @('seatConstants.js', 'seatLogic.js', 'seatDb.js')

$RepoRoot = Split-Path -Parent $PSScriptRoot
$SrcDir = Join-Path $RepoRoot 'cloudfunctions\seat-shared'
$CfDir = Join-Path $RepoRoot 'cloudfunctions'

if (-not (Test-Path -LiteralPath $SrcDir)) {
    Write-Host "[ERROR] shared source dir not found: $SrcDir"
    exit 2
}

if (Test-Path -LiteralPath (Join-Path $SrcDir 'package.json')) {
    Write-Host "[ERROR] cloudfunctions\seat-shared must NOT contain package.json"
    exit 2
}

$same = 0
$missing = New-Object System.Collections.ArrayList
$changed = New-Object System.Collections.ArrayList
$skipped = New-Object System.Collections.ArrayList

foreach ($fn in $SeatFunctions) {
    $targetDir = Join-Path $CfDir $fn
    if (-not (Test-Path -LiteralPath $targetDir)) {
        [void]$skipped.Add($fn)
        continue
    }

    foreach ($file in $SharedFiles) {
        $srcPath = Join-Path $SrcDir $file
        $dstPath = Join-Path $targetDir $file
        $srcText = [System.IO.File]::ReadAllText($srcPath)

        if (Test-Path -LiteralPath $dstPath) {
            $dstText = [System.IO.File]::ReadAllText($dstPath)
            if ($dstText -ceq $srcText) {
                $same++
                continue
            }
            [void]$changed.Add($fn + '/' + $file)
        }
        else {
            [void]$missing.Add($fn + '/' + $file)
        }

        if (-not $Check) {
            Copy-Item -LiteralPath $srcPath -Destination $dstPath -Force
        }
    }
}

if ($Check) {
    Write-Host "[check] functions=$($SeatFunctions.Count) files=$($SharedFiles.Count)"
}
else {
    Write-Host "[copy] functions=$($SeatFunctions.Count) files=$($SharedFiles.Count)"
}

Write-Host "  already identical : $same"

if ($missing.Count -gt 0) {
    Write-Host "  to create : $($missing.Count)"
    foreach ($m in $missing) { Write-Host "    - $m" }
}

if ($changed.Count -gt 0) {
    Write-Host "  to update : $($changed.Count)"
    foreach ($c in $changed) { Write-Host "    - $c" }
}

if ($skipped.Count -gt 0) {
    Write-Host "  skipped (dir not found): $($skipped -join ', ')"
}

if ($Check) {
    if ($missing.Count -gt 0 -or $changed.Count -gt 0) {
        Write-Host ""
        Write-Host "[FAIL] copies differ from source. Run: .\scripts\sync-seat-shared.ps1"
        exit 1
    }
    Write-Host ""
    Write-Host "[OK] all copies identical, safe to upload cloud functions"
    exit 0
}

if ($missing.Count -gt 0 -or $changed.Count -gt 0) {
    Write-Host ""
    Write-Host "[OK] sync done"
}
else {
    Write-Host ""
    Write-Host "[OK] nothing to do"
}
