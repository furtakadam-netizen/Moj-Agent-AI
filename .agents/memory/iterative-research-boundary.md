---
name: Iteracyjny research celu
description: Zasady kontynuowania web researchu aż do pokrycia celu albo bezpiecznego limitu.
---

Research internetowy nie powinien kończyć się po pierwszym fetchu, gdy żądanie wyraźnie wymaga kilku kategorii informacji. Ocena kompletności może być deterministyczna i leksykalna, ale musi korzystać zarówno z celu użytkownika, jak i zebranych wyników.

**Why:** Pojedynczy wynik wyszukiwania często nie zawiera jednocześnie cen, dostępności, porównania, lokalizacji i dokumentacji. Bez ograniczonej kontynuacji agent pozornie kończy zadanie, mimo że ma tylko częściowe dane.

**How to apply:** W ścieżce fallbacku pobieraj najwyżej jedno nowe źródło na cykl wyszukiwania, unikaj ponownego fetchu tego samego URL-a i identycznego query, uruchamiaj uzupełniające wyszukiwanie tylko dla wymagań evidence oraz limituj research do 8 akcji i 3 prób na slot. Rekomendacja, ranking i wybór są derived outputs, nie slotami researchu. Po dwóch akcjach bez poprawy zatrzymaj się jako `PARTIAL_RESULT`; synteza lub wynik częściowy musi zachować wszystkie wykonane źródła.

Gdy żądanie jawnie wymienia kilka rynków, pricing i availability muszą być oceniane per rynek (`price@MARKET`, `availability@MARKET`), a follow-up query musi usuwać pozostałe rynki z tematu i wskazywać konkretny brak. Evidence rynku może wynikać z URL-a, dopasowanego wyniku wyszukiwania lub jednoznacznego query, ale wielorynkowe query samo nie potwierdza pojedynczego rynku.

**Why:** Jeden ogólny slot `location` oraz wspólne query mogą oznaczyć źródło jako częściowe bez informacji, czy brakuje PL, NL czy obu; z kolei literalne `price` odrzuca poprawne dane typu `899 EUR`.

**How to apply:** Rozwijaj sloty tylko wtedy, gdy użytkownik podał konkretne rynki i wymaga ceny/dostępności. Zachowaj globalny budżet i stagnation threshold; niedopasowane wyniki mają pozostać częściowe, a nie być sztucznie potwierdzane.

Modelowa decyzja `final` nie może zakończyć researchu, jeśli stan nie ma pełnego coverage; deterministic fallback musi wtedy wykonać kolejny krok albo zwrócić `PARTIAL_RESULT`. Po pełnym coverage brak syntezy może użyć tylko jawnego, ograniczonego wyniku wyprowadzonego z pobranych stron.

**Why:** Model potrafi zakończyć pętlę po samym wyszukaniu, a quota failure podczas syntezy nie powinien ani tworzyć fałszywego COMPLETE, ani wymuszać udawanej decyzji modelowej.

**How to apply:** Weryfikuj coverage przed utworzeniem syntezy; jeśli wszystkie evidence requirements są potwierdzone, fallback może wybrać najlepiej udokumentowaną opcję i wypisać fakty/źródła, bez uzupełniania brakujących parametrów.

Replay decyzji z Persistent Runnera musi przejść przez Research Completion Guard po odczycie wyniku, ponieważ zapisany wcześniej `FALLBACK final` omija ponowne wykonanie providera. Ostatni wspólny punkt ustawiający `COMPLETED` wymaga tej samej walidacji jako defense in depth.

**Why:** W runtime replay może zwrócić decyzję wygenerowaną przed poprawką lub poza aktualną ścieżką providera; bez guardu w orchestratorze plan może przejść od niepełnego researchu do `COMPLETED`.

**How to apply:** Waliduj replayowany wynik przed rozgałęzieniem na tool/final oraz ponownie przed trwałym ustawieniem statusu planu. Przy niepełnym coverage kontynuuj deterministycznie, a jeśli nie ma kroku — zapisz `PARTIAL_RESULT` z rzeczywistym powodem.

Wymagania techniczne muszą być wykrywane z języka celu, nie tylko z literalnych słów „specyfikacja” lub „funkcje”; prośby o procesor, RAM, pamięć, warianty, Androida, działanie w tle, pliki, powiadomienia, bezpieczeństwo i wsparcie są evidence requirements.

**Why:** Cel może wymagać szczegółowego porównania bez użycia słowa „specyfikacja”. Pominięcie tych wymagań pozwala uznać ogólny fetch cenowo-produktowy za pełne coverage i wygenerować fałszywy wybór.

**How to apply:** Rozszerzaj ogólny specification extractor o techniczne i operacyjne terminy, zachowując recommendation/ranking/choice jako `DERIVED_OUTPUT`; research z samym źródłem bez substantive requirements traktuj jako `insufficient_evidence`.

Ogólne strony katalogowe nie są kandydatem do deterministycznego wyboru; wybór wymaga jednej konkretnej strony produktu z rozpoznawalnym modelem, ceną i konkretną wartością specyfikacji.

**Why:** Strona typu „all smartphones” może zawierać cenę, RAM lub warianty wielu urządzeń, ale nie wiąże tych faktów z jednym wybranym modelem.

**How to apply:** Traktuj `candidate_evidence` jako wejściowe evidence dla derived choice, nie jako samą rekomendację. Jeśli brak konkretnej karty produktu, kontynuuj research albo zwróć `PARTIAL_RESULT`, nigdy nie nazywaj strony katalogowej wybraną opcją.

HTTP 401/403, 404/5xx, timeout i pusty wynik publicznego fetchu są barierami alternatywnego źródła, nie automatycznym HUMAN_ACTION; Human Gateway wymaga dowodu interaktywnej CAPTCHA, logowania lub MFA.

**Why:** Sam status HTTP oznacza, że dane źródło odrzuciło klienta, ale zwykle istnieje autonomiczna droga przez inne źródło. Awans do człowieka zatrzymywał zwykły research.

**How to apply:** Zachowaj nieudany URL jako barrier observation, wyklucz go z kolejnych wyborów i uruchom nowe query dla brakującego slotu w tym samym budżecie. Przy braku alternatywy zwróć `PARTIAL_RESULT`; prawdziwą blokadę interaktywną kieruj do Human Gateway.

Prawdziwa interaktywna bariera webowa musi utworzyć trwały `HUMAN_ACTION` z konkretnym URL-em, instrukcją wykonania CAPTCHA/logowania/MFA i oczekiwanym potwierdzeniem odblokowania.

**Why:** Sam status `WAITING_HUMAN` bez requestu i expected result nie daje człowiekowi wykonalnej czynności ani agentowi stabilnego punktu wznowienia.

**How to apply:** Przekazuj metadane Human Action przez `CorrectionRequiredError`, zapisuj request w Human Gateway i wznawiaj ten sam plan po potwierdzeniu; nie używaj tej ścieżki dla alternatywnych źródeł.

Stagnacja researchu jest prawdziwa dopiero po próbie targeted recovery: najpierw wybierz dostępny `MISSING`, potem `PARTIAL`, z kandydatem i rynkiem w query oraz z deduplikacją hashy.

**Why:** Sama liczba potwierdzonych slotów nie pokazuje, czy pozostało jeszcze sensowne działanie dla jawnie znanego braku.

**How to apply:** Nie zwiększaj budżetu; wykorzystuj istniejące próby i akcje na precyzyjne query. Dopiero brak nowego query/źródła albo wyczerpanie budżetu uzasadnia `STAGNATION`/`PARTIAL_RESULT`.

Market-specific confirmation musi wynikać z fetched source evidence (URL/tytuł/treść), nie z query użytego do znalezienia źródła; source selection powinien preferować binding rynku, requirement, kandydata i użyteczny typ strony.

**Why:** Query `model price Poland` może zwrócić stronę NL; przeniesienie marketu z intencji wyszukiwania do evidence fałszuje `price@PL` i marnuje budżet na podobne listingi.

**How to apply:** Waliduj target query przed wykonaniem, ale podczas confirmation sprawdzaj market binding wyłącznie w provenance źródła. Ranking URL-i powinien karać powtarzalne low-value category/listing/redirect sources.

Osiągnięcie limitu prób slotu przez powtarzające się search nie może blokować fetchu już znalezionego, relevant i jeszcze niepobranego źródła.

**Why:** Próba może zużyć trzy próby slotu na identyczne wyniki, mimo że w tych wynikach istnieje konkretna strona produktu. Limit ma ograniczać kolejne query, nie autonomiczne wydobycie evidence z istniejącego źródła.

**How to apply:** Trzymaj osobną pulę nierozwiązanych slotów do source selection, deduplikuj URL-e kanonicznie, preferuj fetch przed kolejnym search i pozwól continuation przejść mimo stagnation, jeśli istnieje relevant + unfetched source.

Research potrzebuje wewnętrznego continuation step, ale `final.synthesis` wolno utworzyć i wykonać dopiero po `ResearchState = complete`; stary zapisany synthesis step trzeba odroczyć do tego samego gate.

**Why:** Statyczna synteza po pierwszym searchu mieszała fazę decyzji narzędziowej z finalizacją i pozwalała replayowi wyglądać jak przedwczesne zakończenie researchu.

**How to apply:** Trzymaj continuation jako techniczny krok decyzyjny, oznacz go terminalnie przed kolejnym tool call, a właściwy synthesis step twórz dynamicznie dopiero po potwierdzeniu wszystkich required evidence.

`no_new_sources` jest decyzją o wyczerpaniu całej przestrzeni discovery, nie wynikiem braku nowego URL-a dla jednego query albo jednego slotu.

**Why:** Próba mogła mieć wiele `MISSING/PARTIAL` wymagań, a pojedynczy brak wariantu query kończył całą pętlę mimo dostępnych alternatywnych requirementów, source types i candidate discovery.

**How to apply:** Rotuj deterministyczne strategie query, iteruj po wszystkich dostępnych `MISSING` przed `PARTIAL`, uwzględniaj użyteczność źródła dla innych braków i dopiero potem zwracaj `no_new_sources`; nie zwiększaj budżetów.

Każde research query musi zachować subject anchor po normalizacji, a nowy URL bez subject relevance nie może zostać pobrany.

**Why:** Normalizer może zachować generyczną strategię (`specific`, `official`) i odrzucić później dopisany subject; sam nowy URL lub zgodny market nie chroni przed fetchowaniem niepowiązanej domeny.

**How to apply:** Umieszczaj candidate/family anchor przed requirement i strategią, waliduj gotowe query po normalizacji i przed fetch sprawdzaj title/URL/snippet względem anchoru; odrzucone akcje nie zużywają budżetu ani stagnation.

Każdy fallback decyzji modelu, także po błędzie quota/providera, musi ponownie przejść przez ten sam research action guard co odpowiedź modelu.

**Why:** Fallback providerowy może być uruchomiony bez ścieżki parsowania odpowiedzi modelu; pominięcie guarda pozwala surowemu planner/model input wykonać niezweryfikowany search albo fetch.

**How to apply:** Nakładaj `validateFinalResearchQuery` i source relevance przed każdym `web.search`/`web.fetch`, niezależnie od źródła decyzji (`model`, `fallback`, replay); rozpoznawanie researchu musi tolerować diakrytykę celu.

Linki odkryte w pobranej stronie są navigation candidates, nie evidence; do kolejnego fetchu przechodzą dopiero po filtrze exact candidate/family, market i subject.

**Why:** Strona kategorii może prowadzić do właściwej karty produktu, ale jej anchory mogą też zawierać konta, inne modele i niezwiązane produkty. Samo odkrycie URL-a nie potwierdza ceny ani dostępności.

**How to apply:** Wyciągaj ograniczoną listę publicznych anchorów w istniejącym fetch providerze, trzymaj je poza `resultText`/coverage, a do source selection dopuszczaj tylko linki zgodne z aktualnym ResearchSubject i marketem; preferuj exact candidate przed kolejnym search.

Przy konkretnym lookupie kandydat z celu użytkownika jest stabilny; późniejsze evidence nie może go nadpisać innym modelem, a confirmation wymaga także żądanego wariantu.

**Why:** Ostatni pobrany produkt może być innym modelem z podobną ceną, pamięcią i dostępnością; bez stabilnego bindingu fallback może uznać obce evidence za wynik właściwego lookupu.

**How to apply:** Zachowuj requested model jako candidate, wiąż każdy produktowy fetch z modelem i wymaganym storage variant przed potwierdzeniem slotów, a przy braku zgodności zwracaj partial zamiast rekomendować obcy produkt.

Kwota walutowa jest ceną dopiero po lokalnym potwierdzeniu kontekstu sprzedaży; rabat, trade-in, cashback, oszczędność i rata nie potwierdzają price, nawet gdy występują przy właściwym produkcie.

**Why:** Strony zakupowe pokazują wiele kwot obok tego samego wariantu; wybór pierwszej kwoty prowadził do fałszywego potwierdzenia ceny, mimo że właściwa cena sprzedaży była dostępna dalej.

**How to apply:** Przed `price = CONFIRMED` wymagaj kwoty powiązanej z terminem sprzedaży/zakupu i odrzuć kwoty z kontekstem promocyjnym; availability oceniaj osobno na podstawie sygnału zakupu lub stanu magazynowego.

Stare persisted `final.synthesis` przed gate musi być neutralizowane do `research.continue`, a nie tylko pomijane.

**Why:** Sam status `SKIPPED` pozostawia syntezę widoczną w lifecycle i pozwala UI pokazać `search → synthesis → research`, mimo że evidence jest nadal niepełne.

**How to apply:** Przy wznowieniu research planu sprawdź `canSynthesizeResearch(state)` przed wykonaniem następnego kroku; jeśli gate jest zamknięty, przekształć aktywny stary synthesis step w techniczny continuation step. Komunikaty o wykonanym researchu i niedostępnej syntezie rezerwuj dla pełnego evidence.