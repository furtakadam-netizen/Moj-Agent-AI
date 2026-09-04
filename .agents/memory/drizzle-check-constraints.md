---
name: Constrainty CHECK w dev DB
description: Ograniczenia CHECK o tej samej nazwie mogą wymagać ręcznej weryfikacji po zmianie schematu.
---

Przy rozszerzaniu listy dozwolonych wartości w istniejącym constraintcie CHECK nie zakładaj, że `drizzle-kit push` wykryje zmianę definicji, jeśli nazwa constraintu pozostaje taka sama. Po zmianie schematu sprawdź definicję w dev DB i zastosuj zgodną zmianę DDL, jeżeli narzędzie raportuje brak zmian, a runtime nadal odrzuca nową wartość.

**Why:** W trakcie dodawania typu trwałego kroku `human_action` push zgłosił brak zmian, lecz baza nadal miała constraint ograniczający `step_type` do `tool` i `synthesis`.

**How to apply:** Dotyczy zmian list wartości w constraintach CHECK tabel PostgreSQL; po pushu wykonaj kontrolny odczyt `pg_constraint`, zanim uznasz migrację dev za zakończoną.