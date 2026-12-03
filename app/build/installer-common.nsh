; Aether Desktop edition-aware NSIS installer.
; One 与 Multi 使用不同 appId、安装目录、数据目录和卸载清理范围；
; 安装/卸载一个版本时不能删除另一个版本。

!ifndef AETHER_EDITION
  !error "AETHER_EDITION is required"
!endif
!ifndef AETHER_PRODUCT_NAME
  !error "AETHER_PRODUCT_NAME is required"
!endif
!ifndef AETHER_OTHER_PRODUCT_NAME
  !error "AETHER_OTHER_PRODUCT_NAME is required"
!endif
!ifndef AETHER_DATA_DIR
  !error "AETHER_DATA_DIR is required"
!endif
!ifndef AETHER_INSTALL_SUFFIX
  !error "AETHER_INSTALL_SUFFIX is required"
!endif
!ifndef AETHER_SUFFIX_LEN
  !error "AETHER_SUFFIX_LEN is required"
!endif
!ifndef AETHER_UPDATER_DIR
  !error "AETHER_UPDATER_DIR is required"
!endif

!ifndef BUILD_UNINSTALLER

Var /GLOBAL LumenOldUserDir
Var /GLOBAL LumenOldMachineDir

; 安装开始前记录旧的安装位置（HKCU / HKLM 各一份），供 customInstall 比对。
!macro customInit
  ReadRegStr $0 HKCU "${INSTALL_REGISTRY_KEY}" InstallLocation
  ${If} $0 != ""
    StrCpy $LumenOldUserDir $0
  ${EndIf}
  ReadRegStr $0 HKLM "${INSTALL_REGISTRY_KEY}" InstallLocation
  ${If} $0 != ""
    StrCpy $LumenOldMachineDir $0
  ${EndIf}
!macroend

; 删除一个旧安装目录。带多重保护：不能等于/包含新目录、必须是 Lumen/Aether 的已知目录名。
Function LumenCleanOldPath
  Exch $R0
  Push $R1
  Push $R2
  Push $R3
  StrCmp $R0 "" lumenCleanDone
  StrCmp $R0 $INSTDIR lumenCleanDone
  StrLen $R1 $R0
  IntCmp $R1 12 lumenCleanDone lumenCleanDone
  ; 旧 Lumen 目录
  StrCpy $R1 $R0 "" -6
  StrCmp $R1 "\Lumen" lumenKnownPath
  StrCpy $R1 $R0 "" -14
  StrCmp $R1 "\lumen-desktop" lumenKnownPath
  ; 旧单版本 Aether Desktop 目录
  StrCpy $R1 $R0 "" -15
  StrCmp $R1 "\Aether Desktop" lumenKnownPath
  ; 当前 edition 的旧安装目录（不能误伤另一个 edition）
  StrCpy $R1 $R0 "" -${AETHER_SUFFIX_LEN}
  StrCmp $R1 "${AETHER_INSTALL_SUFFIX}" lumenKnownPath
  Goto lumenCleanDone
  lumenKnownPath:
  ; 新目录在旧目录里面（或旧目录在新目录里面）时不删，避免误删刚安装的文件。
  StrLen $R1 $R0
  StrCpy $R2 $INSTDIR $R1
  StrCmp $R2 $R0 lumenCleanDone
  StrLen $R1 $INSTDIR
  StrCpy $R2 $R0 $R1
  StrCmp $R2 $INSTDIR lumenCleanDone
  IfFileExists "$R0\resources\app.asar" 0 lumenCleanDone
  IfFileExists "$R0\Lumen.exe" lumenKnownExecutable
  IfFileExists "$R0\Aether Desktop.exe" lumenKnownExecutable
  IfFileExists "$R0\${AETHER_PRODUCT_NAME}.exe" 0 lumenCleanDone
  lumenKnownExecutable:
  ; 旧版本可能还在运行：先结束进程，等待文件锁释放。
  nsExec::Exec 'taskkill /F /IM Lumen.exe'
  nsExec::Exec 'taskkill /F /IM "Aether Desktop.exe"'
  Sleep 900
  RMDir /r "$R0"
  lumenCleanDone:
  Pop $R3
  Pop $R2
  Pop $R1
  Pop $R0
FunctionEnd

; 文件安装完成后执行：新目录已经就绪，可以安全移除旧目录。
!macro customInstall
  ${If} $installMode == "all"
    ; 迁移到“所有用户”安装时，旧的按用户注册表项会指向被删除的旧目录。
    DeleteRegKey HKCU "${INSTALL_REGISTRY_KEY}"
    DeleteRegKey HKCU "${UNINSTALL_REGISTRY_KEY}"
    !ifdef UNINSTALL_REGISTRY_KEY_2
      DeleteRegKey HKCU "${UNINSTALL_REGISTRY_KEY_2}"
    !endif
  ${EndIf}
  Push "$LumenOldUserDir"
  Call LumenCleanOldPath
  Push "$LumenOldMachineDir"
  Call LumenCleanOldPath
  ; 同一安装目录升级时，去掉旧 EXE 与旧名快捷方式；设置与布局仍留在原数据目录。
  Delete "$INSTDIR\Lumen.exe"
  Delete "$DESKTOP\Lumen.lnk"
  Delete "$DESKTOP\Lumen Desktop.lnk"
  Delete "$DESKTOP\Aether Desktop.lnk"
  Delete "$SMPROGRAMS\Lumen.lnk"
  Delete "$SMPROGRAMS\Lumen Desktop.lnk"
  Delete "$SMPROGRAMS\Aether Desktop.lnk"
  ; 只清当前 edition 的更新缓存；另一个版本的缓存和 QQ 多开资料必须保留。
  RMDir /r "$LOCALAPPDATA\${AETHER_UPDATER_DIR}"
!macroend

; 完成页：保留“运行 Aether”，并在同一个安装向导最后一页追加“开机自启”复选框。
; 勾选后写入与主进程一致的 HKCU Run + StartupApproved，并清理另一版本与旧 AUMID 项。
!macro customFinishPage
  Function StartApp
    ${if} ${isUpdated}
      StrCpy $1 "--updated"
    ${else}
      StrCpy $1 ""
    ${endif}
    ${StdUtils.ExecShellAsUser} $0 "$launchLink" "open" "$1"
  FunctionEnd

  Function AetherEnableAutoStart
    WriteRegStr HKCU "Software\Microsoft\Windows\CurrentVersion\Run" "${AETHER_PRODUCT_NAME}" '"$INSTDIR\${APP_EXECUTABLE_FILENAME}"'
    WriteRegBin HKCU "Software\Microsoft\Windows\CurrentVersion\Explorer\StartupApproved\Run" "${AETHER_PRODUCT_NAME}" "020000000000000000000000"
    DeleteRegValue HKCU "Software\Microsoft\Windows\CurrentVersion\Run" "${AETHER_OTHER_PRODUCT_NAME}"
    DeleteRegValue HKCU "Software\Microsoft\Windows\CurrentVersion\Explorer\StartupApproved\Run" "${AETHER_OTHER_PRODUCT_NAME}"
    DeleteRegValue HKCU "Software\Microsoft\Windows\CurrentVersion\Run" "app.lumen.desktop"
    DeleteRegValue HKCU "Software\Microsoft\Windows\CurrentVersion\Explorer\StartupApproved\Run" "app.lumen.desktop"
    DeleteRegValue HKCU "Software\Microsoft\Windows\CurrentVersion\Run" "app.aether.desktop.one"
    DeleteRegValue HKCU "Software\Microsoft\Windows\CurrentVersion\Explorer\StartupApproved\Run" "app.aether.desktop.one"
  FunctionEnd

  LangString AETHER_AUTOSTART_TEXT 2052 "开机自启（登录 Windows 后自动启动）"
  LangString AETHER_AUTOSTART_TEXT 1033 "Start with Windows (launch Aether after sign-in)"

  !define MUI_FINISHPAGE_RUN
  !define MUI_FINISHPAGE_RUN_FUNCTION "StartApp"
  !define MUI_FINISHPAGE_SHOWREADME
  !define MUI_FINISHPAGE_SHOWREADME_TEXT "$(AETHER_AUTOSTART_TEXT)"
  !define MUI_FINISHPAGE_SHOWREADME_FUNCTION "AetherEnableAutoStart"
  !define MUI_FINISHPAGE_SHOWREADME_NOTCHECKED
  !insertmacro MUI_PAGE_FINISH
!macroend

!endif

; 卸载清理：只清理当前 edition 自己的数据目录与缓存。
!macro customUnInstall
  ${ifNot} ${isUpdated}
    ; 主进程已被卸载器结束，等 taskbar watcher 恢复 Windows 任务栏并退出。
    Sleep 1500
    RMDir /r "$APPDATA\${AETHER_DATA_DIR}"
    RMDir /r "$LOCALAPPDATA\${AETHER_UPDATER_DIR}"
    !if "${AETHER_EDITION}" == "multi"
      RMDir /r "$LOCALAPPDATA\lumen-desktop-updater"
      RMDir /r "$TEMP\lumen-multi"
      Delete "$TEMP\lumen-boot.log"
      Delete "$TEMP\lumen-taskbar-watch.pid"
      Delete "$TEMP\lumen-taskbar-hide.flag"
    !endif
    Delete "$TEMP\lumen-capture.png"
  ${endif}
!macroend
