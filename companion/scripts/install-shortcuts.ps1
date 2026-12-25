# Creates shortcuts for the current Windows user. Run after npm run build.
$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
$exe = (Resolve-Path -LiteralPath (Join-Path $root 'dist\RLCD Deck.exe')).Path
$shell = New-Object -ComObject WScript.Shell
foreach ($knownFolder in @('DesktopDirectory', 'Programs')) {
    $folder = [Environment]::GetFolderPath($knownFolder)
    if (-not $folder) { throw "Missing Windows folder $knownFolder" }
    $file = Join-Path $folder 'RLCD Deck.lnk'
    $link = $shell.CreateShortcut($file)
    if ((Test-Path -LiteralPath $file) -and ($link.TargetPath -ne $exe -or $link.Arguments)) {
        throw "Unrelated shortcut already exists at $file"
    }
    $link.TargetPath = $exe
    $link.WorkingDirectory = $root
    $link.IconLocation = "$exe,0"
    $link.Description = 'RLCD Deck'
    $link.Save()
    $check = $shell.CreateShortcut($file)
    if ($check.TargetPath -ne $exe -or $check.Arguments) { throw "Shortcut verification failed for $file" }
    Write-Output $file
}
