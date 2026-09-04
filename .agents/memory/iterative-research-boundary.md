---
name: Iteracyjny research celu
description: Zasady kontynuowania web researchu aż do pokrycia celu albo bezpiecznego limitu.
---

Research internetowy nie powinien kończyć się po pierwszym fetchu, gdy żądanie wyraźnie wymaga kilku kategorii informacji. Ocena kompletności może być deterministyczna i leksykalna, ale musi korzystać zarówno z celu użytkownika, jak i zebranych wyników.

**Why:** Pojedynczy wynik wyszukiwania często nie zawiera jednocześnie cen, dostępności, porównania, lokalizacji i dokumentacji. Bez ograniczonej kontynuacji agent pozornie kończy zadanie, mimo że ma tylko częściowe dane.

**How to apply:** W ścieżce fallbacku pobieraj najwyżej jedno nowe źródło na cykl wyszukiwania, unikaj ponownego fetchu tego samego URL-a, uruchamiaj uzupełniające wyszukiwanie dla brakujących kategorii i zatrzymaj się po małym, jawnym budżecie. Synteza lub wynik częściowy musi zachować wszystkie wykonane źródła.