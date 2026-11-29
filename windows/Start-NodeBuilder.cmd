@echo off
rem allstarVCR Node Builder launcher for the zip version. Start-NodeBuilder.js does the work: it
rem asks for administrator access (needed to write SD cards) and starts NodeBuilder.ps1 hidden,
rem and brings an already open Node Builder to the front instead of opening a second one.
start "" wscript.exe "%~dp0Start-NodeBuilder.js"
