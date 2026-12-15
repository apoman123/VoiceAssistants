# VoiceAssistants one-line installer for Windows 10 and 11 (stock Windows PowerShell 5.1 and the built-in curl.exe).
#
#   curl.exe -fsSL https://raw.githubusercontent.com/apoman123/VoiceAssistants/main/get.ps1 | powershell -NoProfile -ExecutionPolicy Bypass -Command -
#
# Downloads the latest release's installer, runs it silently (per user, no admin prompt) and opens VoiceAssistants.
# Use curl.exe, not curl: in Windows PowerShell 5.1, curl is an alias for Invoke-WebRequest.
#
# Environment:
#   VOICEASSISTANTS_VERSION   install that release (for example v0.2.0) instead of the latest (JARVIS_VERSION also read)
#   VOICEASSISTANTS_REPO      GitHub owner/repo to download from (default apoman123/VoiceAssistants; JARVIS_REPO also read)
#   VOICEASSISTANTS_URL       exact installer URL to use instead
#   VOICEASSISTANTS_NO_OPEN   set to 1 to install without starting VoiceAssistants
#
# Read from stdin, PowerShell runs each complete statement as soon as it has it, so everything sits in one
# script block that closes on the last line: a download cut off halfway through runs nothing. Keep this file
# ASCII; Windows PowerShell reads piped text in the console code page.

& {
  $ErrorActionPreference = 'Stop'
  $ProgressPreference = 'SilentlyContinue'

  # Keep in step with the "Attach to a draft release" step in .github/workflows/release.yml.
  $name = 'VoiceAssistants-windows-x64-setup.exe'
  $repo = if ($env:VOICEASSISTANTS_REPO) { $env:VOICEASSISTANTS_REPO } elseif ($env:JARVIS_REPO) { $env:JARVIS_REPO } else { 'apoman123/VoiceAssistants' }
  $url = $env:VOICEASSISTANTS_URL
  if (-not $url) {
    $ver = if ($env:VOICEASSISTANTS_VERSION) { $env:VOICEASSISTANTS_VERSION } else { $env:JARVIS_VERSION }
    if ($ver) { $url = "https://github.com/$repo/releases/download/$ver/$name" }
    else { $url = "https://github.com/$repo/releases/latest/download/$name" }
  }

  if (-not [Environment]::Is64BitOperatingSystem) {
    Write-Host 'error: VoiceAssistants needs 64-bit Windows.' -ForegroundColor Red
    exit 1
  }

  $tmp = Join-Path ([IO.Path]::GetTempPath()) ('voiceassistants-' + [Guid]::NewGuid().ToString('N'))
  New-Item -ItemType Directory -Force -Path $tmp | Out-Null
  $setup = Join-Path $tmp $name

  try {
    Write-Host 'VoiceAssistants installer'
    Write-Host "-> downloading $url"
    $curl = Get-Command curl.exe -CommandType Application -ErrorAction SilentlyContinue
    if ($curl) {
      & $curl.Source -fsSL $url -o $setup
      if ($LASTEXITCODE -ne 0) { throw "download failed: $url (curl exit code $LASTEXITCODE)" }
    } else {
      [Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12
      Invoke-WebRequest -Uri $url -OutFile $setup -UseBasicParsing
    }
    if (-not (Test-Path $setup) -or (Get-Item $setup).Length -lt 1MB) { throw "download failed: $url" }

    # Close a running copy so the installer can replace it (jarvis/roamies: program and folder names before the rename).
    $dirs = @((Join-Path $env:LOCALAPPDATA 'VoiceAssistants'), (Join-Path $env:ProgramFiles 'VoiceAssistants'), (Join-Path $env:LOCALAPPDATA 'Jarvis'), (Join-Path $env:ProgramFiles 'Jarvis'))
    Get-Process -Name voiceassistants, jarvis, roamies -ErrorAction SilentlyContinue | Where-Object {
      $p = $_.Path; $p -and ($dirs | Where-Object { $p.StartsWith($_, [StringComparison]::OrdinalIgnoreCase) })
    } | Stop-Process -Force -ErrorAction SilentlyContinue

    Write-Host '-> installing'
    $proc = Start-Process -FilePath $setup -ArgumentList '/S' -Wait -PassThru
    if ($proc.ExitCode -ne 0) { throw "the installer failed (exit code $($proc.ExitCode))" }

    $app = $dirs | ForEach-Object { Join-Path $_ 'voiceassistants.exe' } | Where-Object { Test-Path $_ } | Select-Object -First 1
    if (-not $app) { throw 'the installer finished, but VoiceAssistants is not where it should be' }
    # The programs an install from before the rename left behind (jarvis.exe, roamies.exe and their helpers, in the
    # old Jarvis folders): unused now, so they go.
    foreach ($d in $dirs) {
      foreach ($f in @('jarvis*.exe', 'roamies*.exe')) {
        Get-ChildItem $d -Filter $f -ErrorAction SilentlyContinue | Remove-Item -Force -ErrorAction SilentlyContinue
      }
    }

    if ($env:VOICEASSISTANTS_NO_OPEN -ne '1') { Start-Process -FilePath $app }
    Write-Host "VoiceAssistants is installed in $(Split-Path $app)" -ForegroundColor Green
  } catch {
    Write-Host "error: $($_.Exception.Message)" -ForegroundColor Red
    exit 1
  } finally {
    Remove-Item -Recurse -Force $tmp -ErrorAction SilentlyContinue
  }
}

