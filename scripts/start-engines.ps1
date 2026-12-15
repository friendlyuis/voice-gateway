# Start both voice engines in the background (Chatterbox TTS :8124, Whisper STT :8125).
# Logs land next to this script; stop with the PIDs it prints.
$here = Split-Path -Parent $MyInvocation.MyCommand.Path
$tts = Start-Process -PassThru -WindowStyle Hidden python -ArgumentList "$here\tts-server.py" -RedirectStandardOutput "$here\tts.log" -RedirectStandardError "$here\tts.err.log"
$stt = Start-Process -PassThru -WindowStyle Hidden python -ArgumentList "$here\stt-server.py" -RedirectStandardOutput "$here\stt.log" -RedirectStandardError "$here\stt.err.log"
Write-Host "chatterbox-tts pid $($tts.Id) on http://127.0.0.1:8124/v1 (log: scripts\tts.log)"
Write-Host "faster-whisper  pid $($stt.Id) on http://127.0.0.1:8125/v1 (log: scripts\stt.log)"
