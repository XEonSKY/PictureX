; 安装/卸载钩子：由 scripts/desktop-builder.ts 构建的 picturex-setup.exe 负责注册细节。
; 不在这里直接拼接 PATH —— NSIS 字符串上限 8191 字符，长 PATH 会被截断。
; 默认查看器、PATH 三个选项默认全部关闭；升级时沿用上次保存的选择。
!include "LogicLib.nsh"
!include "nsDialogs.nsh"
!include "MUI2.nsh"

!ifndef BUILD_UNINSTALLER
Var pxAssocImage
Var pxAssocVideo
Var pxAddPath
Var pxArgs
Var pxCheckImage
Var pxCheckVideo
Var pxCheckPath
Var pxHeaderTitle
Var pxHeaderSubtitle
Var pxLabelImage
Var pxLabelVideo
Var pxLabelPath

!macro customInit
  StrCpy $pxAssocImage "0"
  StrCpy $pxAssocVideo "0"
  StrCpy $pxAddPath "0"
  StrCpy $0 "0"
  ReadRegDWORD $0 HKLM "SOFTWARE\PictureX\Installer\Options" "ImageDefault"
  ${If} $0 == "1"
    StrCpy $pxAssocImage "1"
  ${EndIf}
  StrCpy $0 "0"
  ReadRegDWORD $0 HKLM "SOFTWARE\PictureX\Installer\Options" "VideoDefault"
  ${If} $0 == "1"
    StrCpy $pxAssocVideo "1"
  ${EndIf}
  StrCpy $0 "0"
  ReadRegDWORD $0 HKLM "SOFTWARE\PictureX\Installer\Options" "AddToPath"
  ${If} $0 == "1"
    StrCpy $pxAddPath "1"
  ${EndIf}
!macroend

!macro customPageAfterChangeDir
  Page custom pxOptionsPageCreate pxOptionsPageLeave
!macroend

Function pxSetLabels
  StrCmp $LANGUAGE 2052 pxLabelsZh
  StrCpy $pxHeaderTitle "Installation options"
  StrCpy $pxHeaderSubtitle "All options are off by default. Select the ones you want."
  StrCpy $pxLabelImage "Set as default image viewer"
  StrCpy $pxLabelVideo "Set as default video player"
  StrCpy $pxLabelPath "Add bin folder to system PATH"
  Return
pxLabelsZh:
  StrCpy $pxHeaderTitle "安装选项"
  StrCpy $pxHeaderSubtitle "以下选项默认全部关闭，请按需勾选。"
  StrCpy $pxLabelImage "设为默认图片查看器"
  StrCpy $pxLabelVideo "设为默认视频播放器"
  StrCpy $pxLabelPath "将 bin 目录加入系统 PATH"
FunctionEnd

Function pxOptionsPageCreate
  Call pxSetLabels
  !insertmacro MUI_HEADER_TEXT "$pxHeaderTitle" "$pxHeaderSubtitle"
  nsDialogs::Create 1018
  Pop $0
  ${If} $0 == error
    Abort
  ${EndIf}
  ${NSD_CreateCheckbox} 0 8u 100% 14u "$pxLabelImage"
  Pop $pxCheckImage
  ${NSD_CreateCheckbox} 0 32u 100% 14u "$pxLabelVideo"
  Pop $pxCheckVideo
  ${NSD_CreateCheckbox} 0 56u 100% 14u "$pxLabelPath"
  Pop $pxCheckPath
  ${NSD_Uncheck} $pxCheckImage
  ${NSD_Uncheck} $pxCheckVideo
  ${NSD_Uncheck} $pxCheckPath
  ${If} $pxAssocImage == "1"
    ${NSD_Check} $pxCheckImage
  ${EndIf}
  ${If} $pxAssocVideo == "1"
    ${NSD_Check} $pxCheckVideo
  ${EndIf}
  ${If} $pxAddPath == "1"
    ${NSD_Check} $pxCheckPath
  ${EndIf}
  nsDialogs::Show
FunctionEnd

Function pxOptionsPageLeave
  ${NSD_GetState} $pxCheckImage $0
  StrCpy $pxAssocImage $0
  ${NSD_GetState} $pxCheckVideo $0
  StrCpy $pxAssocVideo $0
  ${NSD_GetState} $pxCheckPath $0
  StrCpy $pxAddPath $0
FunctionEnd

!macro customInstall
  StrCpy $pxArgs ""
  ${If} $pxAssocImage == "1"
    StrCpy $pxArgs "$pxArgs --image-default"
  ${EndIf}
  ${If} $pxAssocVideo == "1"
    StrCpy $pxArgs "$pxArgs --video-default"
  ${EndIf}
  ${If} $pxAddPath == "1"
    StrCpy $pxArgs "$pxArgs --add-path"
  ${EndIf}
  DetailPrint "Registering PictureX file associations and selected options..."
  nsExec::ExecToLog '"$INSTDIR\resources\thumbnail\picturex-setup.exe" install "$INSTDIR"$pxArgs'
  Pop $0
  ${If} $0 != 0
    DetailPrint "PictureX setup helper failed with exit code $0"
  ${EndIf}
!macroend
!endif

!macro customUnInstall
  DetailPrint "Unregistering PictureX file associations and settings..."
  nsExec::ExecToLog '"$INSTDIR\resources\thumbnail\picturex-setup.exe" uninstall "$INSTDIR"'
  Pop $0
  ${If} $0 != 0
    DetailPrint "PictureX setup helper cleanup failed with exit code $0"
  ${EndIf}
!macroend
