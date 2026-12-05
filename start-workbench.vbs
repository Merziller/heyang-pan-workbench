' Heyang CloudDrive Studio - Zero-Window Silent Launcher (Windows WScript)
' Copyright (c) 2026 Heyang Zhihui & Merziller (WeChat: Merziller | QQ: 1411574209 | k26789228@gmail.com)
Option Explicit

Dim fso, sh, procEnv, repoDir, mode, scriptRel, bundledNode, nodeBin, extraPath, cmd
Set fso = CreateObject("Scripting.FileSystemObject")
Set sh = CreateObject("WScript.Shell")
Set procEnv = sh.Environment("Process")
repoDir = fso.GetParentFolderName(WScript.ScriptFullName)
sh.CurrentDirectory = repoDir

extraPath = ""
If fso.FolderExists(repoDir & "\runtime\node") Then extraPath = extraPath & repoDir & "\runtime\node;"
If fso.FolderExists(repoDir & "\bin") Then extraPath = extraPath & repoDir & "\bin;"
If Len(extraPath) > 0 Then procEnv("PATH") = extraPath & procEnv("PATH")

bundledNode = repoDir & "\runtime\node\node.exe"
If fso.FileExists(bundledNode) Then
  nodeBin = """" & bundledNode & """"
Else
  nodeBin = "node"
End If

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
cmd = nodeBin & " """ & repoDir & "\" & scriptRel & """ --daemon --open"
sh.Run cmd, 0, False
