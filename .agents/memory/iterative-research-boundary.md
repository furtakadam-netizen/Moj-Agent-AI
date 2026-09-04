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