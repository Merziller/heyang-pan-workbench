' Heyang CloudDrive Studio - Zero-Window Silent Launcher (Windows WScript)
' Copyright (c) 2026 Heyang Zhihui & Merziller (WeChat: Merziller | QQ: 1411574209 | k26789228@gmail.com)
Option Explicit

Dim fso, sh, repoDir, mode, scriptRel, cmd
Set fso = CreateObject("Scripting.FileSystemObject")
Set sh = CreateObject("WScript.Shell")
repoDir = fso.GetParentFolderName(WScript.ScriptFullName)
sh.CurrentDirectory = repoDir

mode = "local"
If WScript.Arguments.Count > 0 Then
  mode = LCase(Trim(WScript.Arguments(0)))
End If

If mode = "spare-laptop" Or mode = "laptop" Then
  scriptRel = "scripts\start-spare-laptop.mjs"
Else
  scriptRel = "scripts\start-local.mjs"
End If

' WindowStyle = 0 -> completely hidden, zero black CMD window!
cmd = "node """ & repoDir & "\" & scriptRel & """ --daemon --open"
sh.Run cmd, 0, False
