import { defineConfig } from 'vitest/config';

// Testy backendu i czystej logiki frontu (Node). Komponenty Angulara nie mają testów jednostkowych.
export default defineConfig({
  test: {
    include: ['src/backend/**/*.test.ts', 'src/app/**/*.test.ts'],
    environment: 'node',
    // Testy nie mogą łączyć się z prawdziwym brokerem MQTT (na serwerze panelu działa) —
    // jego lista urządzeń nadpisywała testowe i psuła testy
    env: { MQTT_URL: 'mqtt://127.0.0.1:1' },
  },
});
