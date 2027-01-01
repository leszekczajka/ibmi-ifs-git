# IFS Git for IBM i

Panel **Source Control** w VS Code dla repozytoriów Git sklonowanych w IFS na IBM i (w PASE).
Rozszerzenie korzysta z połączenia SSH z **Code for IBM i**: komendy `git` są wykonywane na IBM i,
a pliki otwierane są przez system plików Code for IBM i (`streamfile:`).

## Wymagania

- VS Code 1.90 lub nowszy
- rozszerzenie **Code for IBM i** (`halcyontechltd.code-for-ibmi`), połączone z IBM i
- `git` w PASE (domyślnie `/QOpenSys/pkgs/bin/git`, z IBM i Open Source / `yum install git`)

## Instalacja

- **VS Code:** z [Visual Studio Marketplace](https://marketplace.visualstudio.com/items?itemName=leszekczajka.ibmi-ifs-git) (w widoku Extensions wyszukaj „IFS Git for IBM i”).
- **VSCodium i inne edytory zgodne z VS Code:** z [Open VSX](https://open-vsx.org/extension/leszekczajka/ibmi-ifs-git).
- **Bez dostępu do sklepu:** pobierz plik `.vsix` z [GitHub Releases](https://github.com/leszekczajka/ibmi-ifs-git/releases), potem Extensions → menu `…` → **Install from VSIX…**

## Użycie

1. Połącz się z IBM i w Code for IBM i.
2. Otwórz repozytorium na jeden ze sposobów:
   - w **IFS Browser**: prawy przycisk na katalogu → **Open Git Repository...**
   - `Ctrl+Shift+P` → **IFS Git: Open Git Repository...** i podaj ścieżkę w IFS (podpowiadane są foldery wpisanej ścieżki, repozytoria są oznaczone)
   - po prostu otwórz plik z repozytorium – rozszerzenie samo wykryje repozytorium (ustawienie `ifsGit.autoDetect`)

   Nowe repozytorium w katalogu IFS utworzysz przez prawy przycisk na katalogu → **Initialize Git Repository...** (albo przyciskiem w komunikacie „is not inside a git repository”).

   Repozytorium sklonujesz do IFS przez prawy przycisk na katalogu docelowym → **Clone Git Repository...** (albo **IFS Git: Clone Git Repository...** z palety poleceń) i wklejenie adresu repozytorium. Przyciski typu „Clone in VS Code” z Azure DevOps zawsze klonują na dysk lokalny, więc skopiuj zamiast tego adres HTTPS z okna Clone.
3. Pracuj w panelu Source Control jak zwykle: diff, stage/unstage, discard, commit, gałęzie, pull/push.

Otwarte repozytoria są zapamiętywane per system i użytkownik i otwierane automatycznie po kolejnym połączeniu.

## Funkcje

- grupy: Merge Changes, Staged Changes, Changes, Untracked Changes
- diff zmian (index ↔ plik w IFS, HEAD ↔ index), znaczniki zmian przy numerach linii (quick diff)
- stage / unstage / discard pojedynczych plików i całych grup
- commit (Ctrl+Enter), commit --amend, „smart commit” gdy nic nie jest staged
- gałąź na pasku stanu: checkout (lokalne, zdalne, tagi), tworzenie gałęzi
- konflikty scalania: **Accept Current / Incoming / Both Changes** nad każdym konfliktem w plikach z IFS (przyciski VS Code działają tylko dla plików lokalnych), **Open in Merge Editor** dla edytora scalania 3-way (`ifsGit.mergeEditor` otwiera go po kliknięciu) i ostrzeżenie przed stage pliku, który wciąż ma znaczniki konfliktu. Edytor scalania nie ma dla plików z IFS przycisku **Complete Merge** (VS Code pokazuje go tylko dla wbudowanego Gita): gdy nie zostaną żadne konflikty, zapisz wynik (Ctrl+S), zamknij edytor i zrób Stage pliku
- menu Branch (`...` → Branch, układ jak we wbudowanym Gicie): merge (z przerwaniem), zmiana nazwy, usuwanie gałęzi lokalnych i zdalnych, publikowanie
- fetch, pull, push, publish (push -u), sync (pull + push), stash / stash pop
- widok **IFS Git: History**: commity bieżącej gałęzi (niewysłane oznaczone), pliki zmienione w każdym commicie i ich diffy
- **blame**: kto ostatnio zmienił linię z kursorem, na końcu tej linii (po najechaniu szczegóły i zmiany pliku w tym commicie); **IFS Git: Toggle File Blame** (paleta poleceń albo menu kontekstowe edytora) pokazuje autora każdej linii
- litery statusu (M, A, D, U…) w Explorerze i na zakładkach edytora
- po checkout/pull/merge/discard/stash otwarte, niezmodyfikowane edytory są przeładowywane
- log komend: **IFS Git: Show Git Output**

## Ustawienia

| Ustawienie | Domyślnie | Opis |
|---|---|---|
| `ifsGit.gitPath` | `/QOpenSys/pkgs/bin/git` | ścieżka do git w PASE |
| `ifsGit.extraPath` | `["/QOpenSys/pkgs/bin"]` | katalogi dodawane na początek PATH |
| `ifsGit.autoDetect` | `true` | wykrywanie repozytorium przy otwieraniu pliku |
| `ifsGit.autoRefreshInterval` | `0` | odświeżanie co N sekund (0 = tylko po zapisie, po powrocie do okna i po operacjach) |
| `ifsGit.enableSmartCommit` | `false` | commit wszystkich zmian bez pytania, gdy nic nie jest staged |
| `ifsGit.reloadOpenEditors` | `true` | przeładowanie otwartych edytorów po operacjach zmieniających pliki |
| `ifsGit.rememberCredentials` | `true` | zapamiętywanie danych logowania w magazynie haseł VS Code |
| `ifsGit.autofetch` | `false` | okresowy `git fetch` otwartych repozytoriów (tylko z zapisanymi danymi logowania i przy aktywnym oknie); pytanie pojawia się raz |
| `ifsGit.autofetchPeriod` | `180` | odstęp między automatycznymi pobraniami w sekundach |
| `ifsGit.mergeEditor` | `false` | otwieranie plików z konfliktem z Merge Changes w edytorze scalania 3-way |
| `ifsGit.blame.currentLine` | `true` | autor, data i opis commita linii z kursorem, na jej końcu |

## Uwierzytelnianie do zdalnego repozytorium

`fetch`, `pull` i `push` wykonuje git na IBM i. Gdy zdalne repozytorium (HTTP/HTTPS) wymaga logowania,
VS Code pyta o użytkownika i hasło lub PAT, a potem ponawia operację.

- Dane trafiają do gita przez standardowe wejście komendy SSH i pomocniczy skrypt `GIT_ASKPASS`
  (`~/.ifsgit-askpass-v1`, bez żadnych sekretów). Nie pojawiają się w treści komend, logach ani plikach na IBM i.
- Są zapamiętywane w magazynie haseł VS Code (menedżer poświadczeń systemu) osobno dla każdego serwera
  (ustawienie `ifsGit.rememberCredentials`). **IFS Git: Forget Saved Credentials** usuwa je.
- Jeśli w PASE jest już skonfigurowany credential helper albo klucz SSH, działa on jak dotąd.

## Rozwiązywanie problemów

- **„git was not found on the IBM i”** – zainstaluj gita z IBM i Open Source (`yum install git`) albo ustaw
  `ifsGit.gitPath` na miejsce, w którym git jest zainstalowany (pokaże je `which git` w terminalu PASE).
- **„detected dubious ownership in repository”** – katalog repozytorium należy do innego profilu.
  Wykonaj w terminalu PASE polecenie `git config --global --add safe.directory ...`, które git podaje w komunikacie.
- **Repozytorium się nie pojawia** – otwórz **IFS Git: Show Git Output**: każda komenda wysłana do IBM i i jej wynik są tam zapisane.

## Ograniczenia

- zmiany zrobione poza VS Code (np. `git pull` w terminalu PASE) widać po odświeżeniu: przycisk Refresh,
  zapis pliku, powrót do okna VS Code albo `ifsGit.autoRefreshInterval`
- brak: wyboru stasha
- panel Graph VS Code nie pokazuje repozytoriów IFS (wymaga eksperymentalnego API), zamiast niego jest widok IFS Git: History
- pliki muszą być w UTF-8 (typowe dla projektów Node.js); diff plików w EBCDIC nie jest obsługiwany
- każde polecenie to komenda przez SSH, więc operacje są wolniejsze niż na lokalnym repozytorium
