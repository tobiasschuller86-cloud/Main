# Tischtennis-Turnier für Windows

## Installer herunterladen und prüfen

Öffne den gewünschten Eintrag auf der GitHub-Releases-Seite und lade beide
zusammengehörenden Dateien herunter:

- `Tischtennis-Turnier-<Version>-x64-<signed-oder-unsigned>.exe` – der Installer
- `Tischtennis-Turnier-<Version>-x64-<signed-oder-unsigned>.exe.sha256` – die Prüfsumme dazu

Der Zusatz ist je nach Veröffentlichung `signed` oder `unsigned`. Speichere
beide Dateien im selben Ordner. Öffne PowerShell dort und berechne den
SHA-256-Hash des Installers:

```powershell
Get-FileHash -Algorithm SHA256 .\Tischtennis-Turnier-<Version>-x64-<signed-oder-unsigned>.exe
```

Ersetze die Platzhalter im Befehl durch die entsprechenden Teile des
heruntergeladenen Dateinamens.

Öffne die passende `.exe.sha256`-Datei, zum Beispiel mit Editor. Vergleiche
ihren 64-stelligen Hash mit dem Wert in der Spalte `Hash`, den PowerShell
ausgegeben hat. Stimmen die Werte nicht exakt überein, führe den Installer
nicht aus und lade beide Dateien erneut von der Releases-Seite herunter.
Starte das Setup erst, wenn die Hashes übereinstimmen.

## Portable ZIP herunterladen und prüfen

Lade aus demselben GitHub-Release beide zusammengehörenden Dateien herunter:

- `Tischtennis-Turnier-<Version>-x64-<signed-oder-unsigned>.zip` – die portable App
- `Tischtennis-Turnier-<Version>-x64-<signed-oder-unsigned>.zip.sha256` – die Prüfsumme dazu

Speichere beide Dateien im selben Ordner. Öffne PowerShell dort und ersetze im
folgenden Befehl die Platzhalter durch den heruntergeladenen ZIP-Dateinamen:

```powershell
$zip = '.\Tischtennis-Turnier-<Version>-x64-<signed-oder-unsigned>.zip'
$checksumFile = "${zip}.sha256"
if (-not (Test-Path -LiteralPath $zip -PathType Leaf)) {
  throw 'ZIP-Datei fehlt. Lade ZIP und Prüfsummendatei aus demselben Release herunter; verwende keine ungeprüfte ZIP-Datei.'
}
if (-not (Test-Path -LiteralPath $checksumFile -PathType Leaf)) {
  throw 'Prüfsummendatei fehlt. Lade ZIP und Prüfsummendatei aus demselben Release herunter; verwende keine ungeprüfte ZIP-Datei.'
}
$checksumText = [IO.File]::ReadAllText($checksumFile) -replace "`r?`n$", ''
if ($checksumText -notmatch '^([0-9a-fA-F]{64})  ([^\r\n]+)$') {
  throw 'Prüfsummendatei ist ungültig. ZIP nicht entpacken oder starten; lade beide Dateien erneut herunter.'
}
if ($Matches[2] -cne (Split-Path -Leaf $zip)) {
  throw 'Der Dateiname in der Prüfsummendatei stimmt nicht mit der ZIP überein. ZIP nicht entpacken oder starten; lade beide Dateien erneut herunter.'
}
$expectedHash = $Matches[1]
$actualHash = (Get-FileHash -LiteralPath $zip -Algorithm SHA256).Hash
if ($actualHash -ine $expectedHash) {
  throw 'Prüfsumme stimmt nicht überein. ZIP nicht entpacken oder starten; lade beide Dateien erneut herunter.'
}
Write-Host 'Prüfsumme stimmt überein. Die ZIP-Datei kann verwendet werden.'
```

Auf macOS oder Linux speicherst du ebenfalls beide Dateien im selben Ordner,
öffnest dort ein Terminal und ersetzt die Platzhalter durch den heruntergeladenen
ZIP-Dateinamen. Die Prüfsummendatei hat denselben Namen mit zusätzlichem
`.sha256` am Ende:

**macOS:**

```sh
zip='Tischtennis-Turnier-<Version>-x64-<signed-oder-unsigned>.zip'
checksum_file="${zip}.sha256"
shasum -a 256 -c "$checksum_file"
```

**Linux:**

```sh
zip='Tischtennis-Turnier-<Version>-x64-<signed-oder-unsigned>.zip'
checksum_file="${zip}.sha256"
sha256sum --check "$checksum_file"
```

Die Befehle prüfen den SHA-256-Hash der ZIP und ob die Prüfsummendatei den
Namen der ZIP nennt. Eine erfolgreiche Prüfung zeigt `OK`. Bei einer
Abweichung oder einem Fehler die ZIP nicht entpacken oder starten; lade beide
Dateien erneut aus demselben Release herunter.

## Portable ZIP aktualisieren und wiederherstellen

Öffne in der laufenden Windows-App **Einstellungen > Portable ZIP-Version
aktualisieren**. Wähle die neue ZIP und danach einen Zielordner außerhalb des
bisherigen App-Ordners. Die App verlangt die gleichnamige `.zip.sha256`-Datei
im selben Ordner, prüft die Prüfsumme und App-Version, entpackt in einen neuen
Versionsordner und startet erst dann die neue Version. Der bisherige Ordner
wird nicht überschrieben. Beide Versionen verwenden weiter dasselbe
Windows-Benutzerprofil für Turnierdaten.

Wenn die Prüfung fehlschlägt, das Entpacken unterbrochen wird oder die neue
Version nicht startet, lösche nur den neu angelegten beziehungsweise
unvollständigen Versionsordner und starte die bisherige App erneut. Lösche
nicht den Datenordner im Windows-Benutzerprofil. Behalte den alten App-Ordner,
bis du die neue Version mit deinen Turnierdaten geprüft hast.
