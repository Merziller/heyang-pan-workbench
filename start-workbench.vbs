' Heyang CloudDrive Studio - Zero-Window Smart Launcher (Windows WScript)
' Copyright (c) 2026 Heyang Zhihui & Merziller (WeChat: Merziller | QQ: 1411574209 | k26789228@gmail.com)
' Pure ASCII on purpose so Windows Script Host never corrupts UTF-8 under GBK/ANSI code pages.
Option Explicit

Const TITLE_HEX = "79BE67684E9176D85DE5574A"
Const MSG_OCCUPIED_HEX = "672C673A7AEF53E300200034003300310032003000205DF288AB51764ED67A0B5E8F53607528FF0C5E76975E300A79BE67684E9176D85DE5574A300B30028BF7517395ED536075287AEF53E376847A0B5E8F540E91CD8BD53002"
Const MSG_NO_NODE_HEX = "672A68C06D4B52300020004E006F00640065002E006A0073002000320032002E00310033002B00208FD0884C73AF5883FF0C4E14672A627E5230968F53054FBF643A8FD0884C65F60020002800720075006E00740069006D0065005C006E006F00640065005C006E006F00640065002E006500780065002930028BF75B8988C50020004E006F00640065002E006A00730020002800680074007400700073003A002F002F006E006F00640065006A0073002E006F00720067002F0029002062164F7F7528002000570069006E003600340020514D5B8988C57EFF827272483002"
Const MSG_NO_SCRIPT_HEX = "672A627E5230542F52A8811A672CFF0C8BF75B8C657489E3538B65744E2A300A79BE67684E9176D85DE5574A300B76EE5F55540E518D542F52A83002"

Function DecodeU(hexStr)
  Dim i, out
  out = ""
  For i = 1 To Len(hexStr) Step 4
    out = out & ChrW(CLng("&H" & Mid(hexStr, i, 4)))
  Next
  DecodeU = out
End Function

Function QuoteArg(s)
  QuoteArg = """" & Replace(s, """", """""") & """"
End Function

Function ProbeHealthDirect(url)
  Dim http, status, body
  ProbeHealthDirect = "offline"

  On Error Resume Next
  Set http = CreateObject("MSXML2.ServerXMLHTTP.6.0")
  If Err.Number = 0 And Not (http Is Nothing) Then
    http.setProxy 1
    http.setTimeouts 300, 300, 400, 400
    http.open "GET", url, False
    http.setRequestHeader "Accept", "application/json"
    http.send
    If Err.Number = 0 Then
      status = http.status
      body = CStr(http.responseText)
      If status = 200 Then
        If InStr(1, body, "heyang-pan-workbench", 1) > 0 And InStr(1, body, """ok"":false", 1) = 0 Then
          ProbeHealthDirect = "healthy"
        Else
          ProbeHealthDirect = "occupied"
        End If
      End If
      Err.Clear
      On Error GoTo 0
      Exit Function
    End If
  End If
  Err.Clear

  Set http = Nothing
  Set http = CreateObject("WinHttp.WinHttpRequest.5.1")
  If Err.Number = 0 And Not (http Is Nothing) Then
    http.SetProxy 1
    http.SetTimeouts 300, 300, 400, 400
    http.Open "GET", url, False
    http.SetRequestHeader "Accept", "application/json"
    http.Send
    If Err.Number = 0 Then
      status = http.Status
      body = CStr(http.ResponseText)
      If status = 200 Then
        If InStr(1, body, "heyang-pan-workbench", 1) > 0 And InStr(1, body, """ok"":false", 1) = 0 Then
          ProbeHealthDirect = "healthy"
        Else
          ProbeHealthDirect = "occupied"
        End If
      End If
    End If
  End If
  Err.Clear
  On Error GoTo 0
End Function

Function FindNodeExe(fso, sh, repoDir)
  Dim candidate, envPath, parts, i, d
  FindNodeExe = ""

  candidate = repoDir & "\runtime\node\node.exe"
  If fso.FileExists(candidate) Then
    FindNodeExe = candidate
    Exit Function
  End If

  envPath = sh.Environment("Process")("PATH") & ";" & sh.Environment("User")("PATH") & ";" & sh.Environment("System")("PATH")
  parts = Split(envPath, ";")
  For i = 0 To UBound(parts)
    d = Trim(Replace(parts(i), """", ""))
    If Len(d) > 0 Then
      d = sh.ExpandEnvironmentStrings(d)
      If Right(d, 1) = "\" Then d = Left(d, Len(d) - 1)
      candidate = d & "\node.exe"
      If fso.FileExists(candidate) Then
        FindNodeExe = candidate
        Exit Function
      End If
    End If
  Next

  Dim fallbacks(2)
  fallbacks(0) = sh.ExpandEnvironmentStrings("%ProgramFiles%\nodejs\node.exe")
  fallbacks(1) = sh.ExpandEnvironmentStrings("%ProgramFiles(x86)%\nodejs\node.exe")
  fallbacks(2) = sh.ExpandEnvironmentStrings("%LOCALAPPDATA%\Programs\nodejs\node.exe")
  For i = 0 To 2
    If Len(fallbacks(i)) > 0 And fso.FileExists(fallbacks(i)) Then
      FindNodeExe = fallbacks(i)
      Exit Function
    End If
  Next
End Function

Dim fso, sh, procEnv, repoDir, launcherExe, mode, noOpen, forwardArgs, i, arg, low
Set fso = CreateObject("Scripting.FileSystemObject")
Set sh = CreateObject("WScript.Shell")
Set procEnv = sh.Environment("Process")
repoDir = fso.GetParentFolderName(WScript.ScriptFullName)
sh.CurrentDirectory = repoDir

mode = "local"
noOpen = False
forwardArgs = ""
For i = 0 To WScript.Arguments.Count - 1
  arg = Trim(WScript.Arguments(i))
  low = LCase(arg)
  If i = 0 And (low = "local" Or low = "spare-laptop" Or low = "laptop") Then
    mode = low
  End If
  If low = "--no-open" Then noOpen = True
  If Len(arg) > 0 Then
    If Len(forwardArgs) > 0 Then forwardArgs = forwardArgs & " "
    forwardArgs = forwardArgs & QuoteArg(arg)
  End If
Next

' Priority 1: Native Win32 GUI launcher (zero conhost.exe / zero WindowsTerminal.exe on Win11 26H2)
launcherExe = repoDir & "\HeyangPanLauncher.exe"
If fso.FileExists(launcherExe) Then
  If Len(forwardArgs) = 0 Then forwardArgs = mode
  sh.Run QuoteArg(launcherExe) & " " & forwardArgs, 0, False
  WScript.Quit 0
End If

' Priority 2: Graceful fallback when HeyangPanLauncher.exe is absent
Dim portStr, portNum, baseUrl, healthState
portStr = Trim(procEnv("PORT"))
portNum = 43120
If IsNumeric(portStr) Then
  If CLng(portStr) > 0 And CLng(portStr) <= 65535 Then portNum = CLng(portStr)
End If
baseUrl = "http://127.0.0.1:" & CStr(portNum)

healthState = ProbeHealthDirect(baseUrl & "/api/health")
If healthState = "healthy" Then
  If Not noOpen Then sh.Run baseUrl, 1, False
  WScript.Quit 0
ElseIf healthState = "occupied" Then
  MsgBox DecodeU(MSG_OCCUPIED_HEX), 4144, DecodeU(TITLE_HEX)
  WScript.Quit 2
End If

Dim scriptRel, scriptFull, nodeBin, extraPath, openFlag, cmd
If mode = "spare-laptop" Or mode = "laptop" Then
  scriptRel = "scripts\start-spare-laptop.mjs"
Else
  scriptRel = "scripts\start-local.mjs"
End If
scriptFull = repoDir & "\" & scriptRel
If Not fso.FileExists(scriptFull) Then
  MsgBox DecodeU(MSG_NO_SCRIPT_HEX), 4112, DecodeU(TITLE_HEX)
  WScript.Quit 1
End If

extraPath = ""
If fso.FolderExists(repoDir & "\runtime\node") Then extraPath = extraPath & repoDir & "\runtime\node;"
If fso.FolderExists(repoDir & "\bin") Then extraPath = extraPath & repoDir & "\bin;"
If Len(extraPath) > 0 Then procEnv("PATH") = extraPath & procEnv("PATH")

nodeBin = FindNodeExe(fso, sh, repoDir)
If Len(nodeBin) = 0 Then
  MsgBox DecodeU(MSG_NO_NODE_HEX), 4112, DecodeU(TITLE_HEX)
  WScript.Quit 1
End If

If noOpen Then
  openFlag = " --no-open"
Else
  openFlag = " --open"
End If

cmd = QuoteArg(nodeBin) & " " & QuoteArg(scriptFull) & " --daemon" & openFlag
sh.Run cmd, 0, False
WScript.Quit 0
