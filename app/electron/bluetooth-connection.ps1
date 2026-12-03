$script:utf8ConsoleEncoding = [System.Text.UTF8Encoding]::new($false)
[Console]::InputEncoding = $script:utf8ConsoleEncoding
[Console]::OutputEncoding = $script:utf8ConsoleEncoding

$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'

# This process deliberately owns a LE GATT session for the lifetime of the
# request. BluetoothLEDevice.FromIdAsync alone does not initiate a connection.
Add-Type -AssemblyName System.Runtime.WindowsRuntime
$null = [Windows.Devices.Enumeration.DeviceInformation,Windows.Devices.Enumeration,ContentType=WindowsRuntime]
$null = [Windows.Devices.Bluetooth.BluetoothDevice,Windows.Devices.Bluetooth,ContentType=WindowsRuntime]
$null = [Windows.Devices.Bluetooth.BluetoothLEDevice,Windows.Devices.Bluetooth,ContentType=WindowsRuntime]
$null = [Windows.Devices.Bluetooth.GenericAttributeProfile.GattSession,Windows.Devices.Bluetooth,ContentType=WindowsRuntime]

$asTask = ([System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object {
  $_.Name -eq 'AsTask' -and $_.GetParameters().Count -eq 1 -and
  $_.GetParameters()[0].ParameterType.Name -like 'IAsyncOperation?1'
})[0]

function Await($operation, $resultType) {
  $task = $asTask.MakeGenericMethod($resultType).Invoke($null, @($operation))
  $timeout = 12000
  if ($script:deadline) {
    $timeout = [Math]::Max(1, [int]($script:deadline - [DateTime]::UtcNow).TotalMilliseconds)
  }
  if (-not $task.Wait($timeout)) { throw 'Windows Bluetooth operation timed out.' }
  $task.Result
}

function Write-Result($value) {
  [Console]::Out.WriteLine((ConvertTo-Json -InputObject $value -Compress -Depth 5))
  [Console]::Out.Flush()
}

function Dispose-Session {
  if ($script:session) {
    try { $script:session.MaintainConnection = $false } catch {}
    try { $script:session.Dispose() } catch {}
    $script:session = $null
  }
  if ($script:device) {
    try { $script:device.Dispose() } catch {}
    $script:device = $null
  }
}

function Find-PairedDevice($deviceId) {
  $selector = [Windows.Devices.Bluetooth.BluetoothDevice]::GetDeviceSelectorFromPairingState($true)
  $items = Await ([Windows.Devices.Enumeration.DeviceInformation]::FindAllAsync($selector)) ([Windows.Devices.Enumeration.DeviceInformationCollection])
  $matches = @($items | Where-Object { [string]::Equals([string]$_.Id, $deviceId, [StringComparison]::OrdinalIgnoreCase) })
  if ($matches.Count -ne 1) { return @{ device = $null; all = @($items) } }
  return @{ device = $matches[0]; all = @($items) }
}

function Read-ConnectionState($deviceId) {
  $bluetooth = Await ([Windows.Devices.Bluetooth.BluetoothDevice]::FromIdAsync($deviceId)) ([Windows.Devices.Bluetooth.BluetoothDevice])
  if (-not $bluetooth) { return 'Unknown' }
  try { return $bluetooth.ConnectionStatus.ToString() }
  finally { try { $bluetooth.Dispose() } catch {} }
}

function Test-TargetConnectionState($state, $action) {
  if ($action -eq 'connect') {
    return [string]::Equals([string]$state, 'Connected', [StringComparison]::Ordinal)
  }
  if ($action -eq 'disconnect') {
    return [string]::Equals([string]$state, 'Disconnected', [StringComparison]::Ordinal)
  }
  return $false
}

function Get-SettingsWindows {
  $root = [System.Windows.Automation.AutomationElement]::RootElement
  $children = $root.FindAll([System.Windows.Automation.TreeScope]::Children, [System.Windows.Automation.Condition]::TrueCondition)
  $found = @()
  foreach ($child in $children) {
    try {
      if ($child.Current.ControlType -ne [System.Windows.Automation.ControlType]::Window) { continue }
      if ($child.Current.Name -in @('Settings', '设置')) {
        $owner = Get-Process -Id $child.Current.ProcessId -ErrorAction SilentlyContinue
        if ($owner -and $owner.ProcessName -in @('SystemSettings', 'ApplicationFrameHost')) { $found += $child }
      }
    } catch {}
  }
  return ,$found
}

function Get-ExactDeviceActionButton($window, $deviceName, $pairedNames, $action) {
  $expected = if ($action -eq 'connect') { @('Connect', '连接') } else { @('Disconnect', '断开连接', '断开') }
  $rowTypeIds = @(
    [System.Windows.Automation.ControlType]::ListItem.Id,
    [System.Windows.Automation.ControlType]::DataItem.Id,
    [System.Windows.Automation.ControlType]::TreeItem.Id,
    [System.Windows.Automation.ControlType]::Group.Id
  )
  $walker = [System.Windows.Automation.TreeWalker]::ControlViewWalker
  $all = $window.FindAll([System.Windows.Automation.TreeScope]::Descendants, [System.Windows.Automation.Condition]::TrueCondition)
  $candidates = @{}

  foreach ($namedElement in $all) {
    try { if ($namedElement.Current.Name -cne $deviceName) { continue } } catch { continue }
    $ancestor = $namedElement
    for ($depth = 0; $depth -lt 8 -and $ancestor; $depth++) {
      try {
        $controlTypeId = $ancestor.Current.ControlType.Id
        if ($rowTypeIds -contains $controlTypeId) {
          $contents = $ancestor.FindAll([System.Windows.Automation.TreeScope]::Subtree, [System.Windows.Automation.Condition]::TrueCondition)
          $deviceNames = @{}
          foreach ($content in $contents) {
            try {
              foreach ($pairedName in $pairedNames) {
                if ([string]::Equals($content.Current.Name, $pairedName, [StringComparison]::OrdinalIgnoreCase)) {
                  $deviceNames[$pairedName.ToLowerInvariant()] = $pairedName
                }
              }
            } catch {}
          }
          if ($deviceNames.Count -eq 1 -and $deviceNames.ContainsKey($deviceName.ToLowerInvariant())) {
            $buttons = @($contents | Where-Object {
              try {
                $_.Current.ControlType -eq [System.Windows.Automation.ControlType]::Button -and
                  $_.Current.IsEnabled -and -not $_.Current.IsOffscreen -and $expected -ccontains $_.Current.Name
              }
              catch { $false }
            })
            if ($buttons.Count -eq 1) {
              $buttonKey = (([int[]]$buttons[0].GetRuntimeId()) -join '.')
              if (-not $candidates.ContainsKey($buttonKey) -or $depth -lt $candidates[$buttonKey].depth) {
                $candidates[$buttonKey] = @{ button = $buttons[0]; depth = $depth }
              }
            }
          }
        }
      } catch {}
      try { $ancestor = $walker.GetParent($ancestor) } catch { break }
    }
  }

  if ($candidates.Count -ne 1) { return $null }
  return @($candidates.Values)[0].button
}

function Get-SettingsActionFailureText($window, $deviceName, $pairedNames) {
  $markers = @('此项不起作用', '仍可检测到', "This didn't work", 'still discoverable')
  $all = $window.FindAll([System.Windows.Automation.TreeScope]::Descendants, [System.Windows.Automation.Condition]::TrueCondition)
  foreach ($candidate in $all) {
    try {
      if ($candidate.Current.ControlType -ne [System.Windows.Automation.ControlType]::Group) { continue }
      $contents = $candidate.FindAll([System.Windows.Automation.TreeScope]::Subtree, [System.Windows.Automation.Condition]::TrueCondition)
      $deviceNames = @{}
      foreach ($content in $contents) {
        try {
          foreach ($pairedName in $pairedNames) {
            if ([string]::Equals([string]$content.Current.Name, [string]$pairedName, [StringComparison]::OrdinalIgnoreCase)) {
              $deviceNames[$pairedName.ToLowerInvariant()] = $pairedName
            }
          }
        } catch {}
      }
      if ($deviceNames.Count -ne 1 -or -not $deviceNames.ContainsKey($deviceName.ToLowerInvariant())) { continue }
      foreach ($content in $contents) {
        try {
          if ($content.Current.ControlType -ne [System.Windows.Automation.ControlType]::Text) { continue }
          $text = [string]$content.Current.Name
          foreach ($marker in $markers) {
            if ($text.IndexOf($marker, [StringComparison]::OrdinalIgnoreCase) -ge 0) { return $text }
          }
        } catch {}
      }
    } catch {}
  }
  return ''
}

function Invoke-SettingsBluetoothAction($request, $paired) {
  $deviceName = [string]$paired.device.Name
  if ([string]::IsNullOrWhiteSpace($deviceName)) {
    Write-Result @{ ok = $false; supported = $true; assisted = $true; code = 'manual-required'; verified = $false; message = 'Windows 未提供设备名称，无法安全定位唯一设置行。' }
    return
  }
  $sameNameCount = @($paired.all | Where-Object {
    [string]::Equals([string]$_.Name, $deviceName, [StringComparison]::OrdinalIgnoreCase)
  }).Count
  if ($sameNameCount -ne 1) {
    Write-Result @{ ok = $false; supported = $true; assisted = $true; code = 'manual-required'; verified = $false; message = '存在同名已配对设备，无法唯一定位设置行；请在 Windows 蓝牙设置中手动操作。' }
    return
  }
  $pairedNames = @($paired.all | ForEach-Object { [string]$_.Name } | Select-Object -Unique)

  $action = [string]$request.action
  $wantConnected = $action -eq 'connect'
  try {
    $before = Read-ConnectionState $request.id
    if (Test-TargetConnectionState $before $action) {
      Write-Result @{ ok = $true; supported = $true; assisted = $true; code = 'already-in-state'; action = $action; verified = $true; changed = $false; connected = $wantConnected; message = '已重新读取 Windows 蓝牙状态，设备已处于目标状态。' }
      return
    }

    Start-Process 'ms-settings:bluetooth' -ErrorAction Stop | Out-Null
    Add-Type -AssemblyName UIAutomationClient
    Add-Type -AssemblyName UIAutomationTypes
    $button = $null
    $discoveryDeadline = [DateTime]::UtcNow.AddSeconds(6)
    $lastDiscoveryTime = $script:deadline.AddSeconds(-5)
    if ($discoveryDeadline -gt $lastDiscoveryTime) { $discoveryDeadline = $lastDiscoveryTime }
    while ([DateTime]::UtcNow -lt $discoveryDeadline -and -not $button) {
      foreach ($window in (Get-SettingsWindows)) {
        $button = Get-ExactDeviceActionButton $window $deviceName $pairedNames $action
        if ($button) { break }
      }
      if (-not $button) { Start-Sleep -Milliseconds 250 }
    }
    if (-not $button) {
      Write-Result @{ ok = $false; supported = $true; assisted = $true; code = 'manual-required'; action = $action; verified = $false; message = 'Windows 设置未暴露可唯一定位的设备连接按钮；设置页已打开，请手动操作。' }
      return
    }

    $settingsFailureBaseline = @()
    foreach ($window in (Get-SettingsWindows)) {
      $settingsFailure = Get-SettingsActionFailureText $window $deviceName $pairedNames
      if ($settingsFailure) { $settingsFailureBaseline += [string]$settingsFailure }
    }
    $lastSettingsFailures = @($settingsFailureBaseline | Sort-Object -Unique)

    $invoke = $button.GetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern)
    $invoke.Invoke()
    $buttonInvoked = $true
    $nextSettingsCheck = [DateTime]::MinValue
    while ([DateTime]::UtcNow -lt $script:deadline) {
      $state = Read-ConnectionState $request.id
      if (Test-TargetConnectionState $state $action) {
        Write-Result @{ ok = $true; supported = $true; assisted = $true; code = 'state-verified'; action = $action; verified = $true; changed = $true; connected = $wantConnected; buttonInvoked = $true; message = '已通过 Windows 设置执行操作，并重新读取到目标蓝牙状态。' }
        return
      }
      if ([DateTime]::UtcNow -ge $nextSettingsCheck) {
        $settingsFailures = @()
        foreach ($window in (Get-SettingsWindows)) {
          $settingsFailure = Get-SettingsActionFailureText $window $deviceName $pairedNames
          if ($settingsFailure) { $settingsFailures += [string]$settingsFailure }
        }
        $freshSettingsFailures = @($settingsFailures | Where-Object { $lastSettingsFailures -notcontains [string]$_ })
        if ($freshSettingsFailures.Count -gt 0) {
          $settingsFailure = [string]$freshSettingsFailures[0]
          $actionVerb = if ($action -eq 'connect') { '连接' } else { '断开' }
          Write-Result @{ ok = $false; supported = $true; assisted = $true; code = 'settings-action-rejected'; action = $action; verified = $false; buttonInvoked = $true; settingsMessage = $settingsFailure; message = "Windows 设置无法${actionVerb}此设备：$settingsFailure" }
          return
        }
        $lastSettingsFailures = @($settingsFailures | Sort-Object -Unique)
        $nextSettingsCheck = [DateTime]::UtcNow.AddMilliseconds(750)
      }
      Start-Sleep -Milliseconds 350
    }
    Write-Result @{ ok = $false; supported = $true; assisted = $true; code = 'verification-timeout'; action = $action; verified = $false; buttonInvoked = $true; message = '已请求 Windows 设置操作，但 15 秒内未验证到目标状态；请检查仍打开的设置页。' }
  } catch {
    Write-Result @{ ok = $false; supported = $true; assisted = $true; code = 'manual-required'; action = $action; verified = $false; message = 'Windows 设置未能提供可安全调用的连接按钮；设置页已打开，请手动操作。'; detail = ([string]$_.Exception.Message).Substring(0, [Math]::Min(300, ([string]$_.Exception.Message).Length)) }
  } finally {
    $script:deadline = $null
  }
}

$script:session = $null
$script:device = $null
$request = $null

try {
  $line = [Console]::In.ReadLine()
  if ([string]::IsNullOrWhiteSpace($line)) { return }
  $request = $line | ConvertFrom-Json
  $deviceId = [string]$request.id
  $address = ([string]$request.address -replace '[:-]', '').ToUpperInvariant()
  if ($request.transport -eq 'settings-uia') { $script:deadline = [DateTime]::UtcNow.AddSeconds(15) }

  if ($request.action -notin @('connect', 'disconnect') -or $deviceId.Length -lt 1 -or $deviceId.Length -gt 512 -or
      $address -notmatch '^[0-9A-F]{12}$') {
    Write-Result @{ ok = $false; supported = $false; code = 'invalid-device'; message = '设备标识无效。' }
    return
  }
  $expectedAddress = [Convert]::ToUInt64($address, 16)

  if ($request.transport -eq 'settings-uia') {
    $script:deadline = [DateTime]::UtcNow.AddSeconds(15)
    $pairedResult = Find-PairedDevice $deviceId
    $paired = $pairedResult.device
    if (-not $paired) {
      Write-Result @{ ok = $false; supported = $false; code = 'paired-device-not-found'; message = '此设备不在当前用户的已配对蓝牙设备列表中。' }
      return
    }

    $identity = Await ([Windows.Devices.Bluetooth.BluetoothDevice]::FromIdAsync($paired.Id)) ([Windows.Devices.Bluetooth.BluetoothDevice])
    if (-not $identity) {
      Write-Result @{ ok = $false; supported = $false; code = 'device-unavailable'; message = 'Windows 当前无法打开此蓝牙设备。' }
      return
    }
    if (-not [string]::Equals([string]$identity.DeviceId, $deviceId, [StringComparison]::OrdinalIgnoreCase)) {
      try { $identity.Dispose() } catch {}
      Write-Result @{ ok = $false; supported = $false; code = 'device-id-mismatch'; message = 'Windows 返回的设备 ID 与请求不匹配，已取消操作。' }
      return
    }
    if ([UInt64]$identity.BluetoothAddress -ne $expectedAddress) {
      try { $identity.Dispose() } catch {}
      Write-Result @{ ok = $false; supported = $false; code = 'device-id-address-mismatch'; message = '设备 ID 与蓝牙地址不匹配，已取消操作。' }
      return
    }

    try { $identity.Dispose() } catch {}
    Invoke-SettingsBluetoothAction $request $pairedResult
    return
  }

  if ($request.transport -ne 'le-gatt' -or $request.action -ne 'connect') {
    Write-Result @{ ok = $false; supported = $false; code = 'unsupported-profile'; message = '经典蓝牙音频连接/断开没有可由此模块直接调用的通用公开 API。' }
    return
  }

  # BLE requests are resolved only through the paired BLE selector. Do not
  # query the classic device selector or instantiate BluetoothDevice here.
  $leSelector = [Windows.Devices.Bluetooth.BluetoothLEDevice]::GetDeviceSelectorFromPairingState($true)
  $leItems = Await ([Windows.Devices.Enumeration.DeviceInformation]::FindAllAsync($leSelector)) ([Windows.Devices.Enumeration.DeviceInformationCollection])
  $leMatches = @($leItems | Where-Object { [string]::Equals([string]$_.Id, $deviceId, [StringComparison]::OrdinalIgnoreCase) })
  if ($leMatches.Count -ne 1) {
    Write-Result @{ ok = $false; supported = $false; code = 'paired-le-device-not-found'; message = '此设备不在当前用户的已配对 BLE GATT 设备列表中。' }
    return
  }

  $script:device = Await ([Windows.Devices.Bluetooth.BluetoothLEDevice]::FromIdAsync($leMatches[0].Id)) ([Windows.Devices.Bluetooth.BluetoothLEDevice])
  if (-not $script:device) {
    Write-Result @{ ok = $false; supported = $false; code = 'device-unavailable'; message = 'Windows 当前无法打开此 BLE 设备。' }
    return
  }
  if (-not [string]::Equals([string]$script:device.DeviceId, $deviceId, [StringComparison]::OrdinalIgnoreCase)) {
    Write-Result @{ ok = $false; supported = $false; code = 'device-id-mismatch'; message = 'Windows 返回的 BLE 设备 ID 与请求不匹配，已取消操作。' }
    return
  }
  if ([UInt64]$script:device.BluetoothAddress -ne $expectedAddress) {
    Write-Result @{ ok = $false; supported = $false; code = 'device-id-address-mismatch'; message = 'BLE 设备 ID 与蓝牙地址不匹配，已取消操作。' }
    return
  }

  $script:session = Await ([Windows.Devices.Bluetooth.GenericAttributeProfile.GattSession]::FromDeviceIdAsync($script:device.BluetoothDeviceId)) ([Windows.Devices.Bluetooth.GenericAttributeProfile.GattSession])
  if (-not $script:session) {
    Write-Result @{ ok = $false; supported = $false; code = 'gatt-session-unavailable'; message = 'Windows 未为此 BLE 设备提供 GATT 连接会话。' }
    return
  }

  $script:session.MaintainConnection = $true
  $isConnected = $script:device.ConnectionStatus.ToString() -eq 'Connected'
  Write-Result @{
    ok = $true
    supported = $true
    code = 'connect-requested'
    requested = $true
    connected = $isConnected
    message = $(if ($isConnected) { 'Windows 已报告 BLE 设备连接；本应用正在保持 GATT 会话。' } else { 'Windows 已接受 BLE GATT 连接请求；设备尚未报告已连接，系统会在设备可用时连接。' })
  }

  # Keep the WinRT references alive; disposing them immediately would release
  # this app's connection request. A later JSON line releases only our session.
  while ($true) {
    $commandLine = [Console]::In.ReadLine()
    if ($null -eq $commandLine) { break }
    if ([string]::IsNullOrWhiteSpace($commandLine)) { continue }
    try { $command = $commandLine | ConvertFrom-Json } catch { continue }
    if ($command.action -eq 'disconnect' -or $command.action -eq 'close') {
      Dispose-Session
      Write-Result @{
        ok = $true
        supported = $true
        code = 'app-session-released'
        released = $true
        disconnected = $false
        message = '已释放本应用的 BLE GATT 连接请求；Windows 或其他程序仍在使用设备时，蓝牙链路可能继续保持。'
      }
      break
    }
  }
} catch {
  Write-Result @{ ok = $false; supported = $true; code = 'windows-bluetooth-error'; message = 'Windows 未能完成 BLE GATT 操作。'; detail = ([string]$_.Exception.Message).Substring(0, [Math]::Min(300, ([string]$_.Exception.Message).Length)) }
} finally {
  Dispose-Session
}
