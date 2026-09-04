---
name: Expo Secure Store w preview
description: Różnica między natywnym Secure Store a webowym preview dla klienta Expo.
---

Na fizycznym Androidzie token bridge’a powinien być przechowywany przez `expo-secure-store`, natomiast webowy preview Expo może nie udostępniać natywnej implementacji Secure Store. Dla preview należy użyć jawnie ograniczonego fallbacku do AsyncStorage, bez zmiany ścieżki native.

**Why:** Webowy preview może załadować moduł Secure Store, ale wywołanie natywnego runtime kończy się błędem zamiast bezpiecznego braku funkcji.

**How to apply:** Rozdziel odczyt/zapis/usuwanie tokenu po `Platform.OS`; traktuj AsyncStorage jako pomoc testową preview, nigdy jako zamiennik storage na Androidzie.