$ErrorActionPreference = 'SilentlyContinue'
[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false)
$packages = @{}
Get-AppxPackage | ForEach-Object { $packages[$_.PackageFamilyName] = $_ }
$entries = @{}
function Find-PackageLogo($location, $relative) {
  if (!$location -or !$relative -or $relative -like 'ms-resource:*') { return '' }
  $base = Join-Path $location $relative
  $directory = Split-Path $base -Parent
  $stem = [IO.Path]::GetFileNameWithoutExtension($base)
  $extension = [IO.Path]::GetExtension($base)
  $candidates = @(Get-ChildItem -LiteralPath $directory -File | Where-Object {
    ($_.Name -eq ($stem + $extension) -or $_.Name -like ($stem + '.*' + $extension)) -and $_.Name -notmatch 'contrast-(black|white|high)'
  } | Sort-Object @{Expression={
    $score = 0
    if ($_.Name -match 'targetsize-(\d+)') { $score += 1000 + [int]$Matches[1] }
    elseif ($_.Name -match 'scale-(\d+)') { $score += [int]$Matches[1] }
    if ($_.Name -match 'altform-unplated') { $score += 2000 }
    if ($_.Name -match 'lightunplated') { $score -= 1000 }
    $score
  };Descending=$true})
  if ($candidates.Count -gt 0) { return $candidates[0].FullName }
  return ''
}
# AppsFolder supplies localized names; Get-StartApps also works when a Shell folder is unavailable.
$shell = New-Object -ComObject Shell.Application
$folder = $shell.NameSpace('shell:AppsFolder')
if ($folder) {
  foreach ($item in $folder.Items()) {
    $id = [string]$item.ExtendedProperty('System.AppUserModel.ID')
    if (!$id) { $id = [string]$item.Path }
    if ($id -match '^[^!\\]+![^!\\]+$') { $entries[$id] = [string]$item.Name }
  }
}
Get-StartApps | ForEach-Object {
  if ($_.AppID -match '^[^!\\]+![^!\\]+$' -and !$entries.ContainsKey($_.AppID)) { $entries[$_.AppID] = $_.Name }
}
$result = @(foreach ($id in $entries.Keys) {
  $family, $applicationId = $id -split '!', 2
  $package = $packages[$family]
  $target = ''
  $aliases = @()
  $logoPath = ''
  if ($package -and $package.InstallLocation) {
    $manifestFile = Join-Path $package.InstallLocation 'AppxManifest.xml'
    try {
      [xml]$manifest = Get-Content -LiteralPath $manifestFile -Raw -Encoding UTF8 -ErrorAction Stop
      $application = $manifest.SelectNodes("//*[local-name()='Application']") | Where-Object { $_.Id -eq $applicationId } | Select-Object -First 1
      $visual = $application.SelectSingleNode("./*[local-name()='VisualElements']")
      foreach ($relative in @([string]$visual.Square44x44Logo, [string]$visual.Square150x150Logo, [string]$manifest.Package.Properties.Logo)) {
        $logoPath = Find-PackageLogo $package.InstallLocation $relative
        if ($logoPath) { break }
      }
      $executable = [string]$application.Executable
      if ($executable -and $executable -notmatch '^\$') {
        $target = Join-Path $package.InstallLocation $executable
        $aliases = @([IO.Path]::GetFileNameWithoutExtension($executable))
      }
    } catch { }
  }
  $name = [string]$entries[$id]
  if (!$name -or $name -like 'ms-resource:*') { continue }
  # Keep the installed display name; the user prefers ChatGPT for this package.
  if ($family -like 'OpenAI.Codex_*') { $name = 'ChatGPT' }
  [pscustomobject]@{
    name = $name
    aumid = $id
    packageFamily = $family
    target = $target
    logoPath = $logoPath
    isFramework = [bool]$package.IsFramework
    isSystem = [bool]($package -and $package.InstallLocation -like ($env:WINDIR + '\SystemApps\*'))
    processAliases = $aliases
    lnk = 'shell:AppsFolder\' + $id
    source = 'store'
    args = ''
  }
})
ConvertTo-Json -InputObject $result -Depth 4 -Compress
