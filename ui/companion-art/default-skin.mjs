// Browser-safe mirror of the local declarative Skywing skin (ui/companion-art/manifest.json + *.svg).
// Kept in sync with disk files and verified by tests/companion.test.mjs.

export const DEFAULT_SKIN_MANIFEST = Object.freeze({
  schemaVersion: 1,
  id: 'skywing',
  name: 'Skywing',
  author: 'Open Skydive',
  description: 'Original Open Skydive gliding canopy companion skin.',
  mode: 'illustrated',
  defaultSize: 'md',
  themes: {
    light: {
      surface: '#ffffff',
      border: '#d6e0f0',
      accent: '#205de8',
      text: '#172234',
      badge: '#e8f0ff',
    },
    dark: {
      surface: '#162033',
      border: '#2b3d5c',
      accent: '#66b9eb',
      text: '#eef4ff',
      badge: '#223452',
    },
  },
  states: {
    idle: 'idle.svg',
    listening: 'listening.svg',
    thinking: 'thinking.svg',
    acting: 'acting.svg',
    waiting: 'waiting.svg',
    success: 'success.svg',
    error: 'error.svg',
    sleeping: 'sleeping.svg',
  },
})

export const DEFAULT_SKIN_FILES = Object.freeze({
  'idle.svg': `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64" width="64" height="64">
  <circle cx="32" cy="32" r="29" fill="#eef4ff" stroke="#c8d8f4" stroke-width="2"/>
  <path d="M11 28C12.5 16.5 21 10 32 10S51.5 16.5 53 28C48.5 24.4 44.2 24.8 40.3 28C36.1 24.5 27.9 24.5 23.7 28C19.8 24.8 15.5 24.4 11 28Z" fill="#205de8"/>
  <path d="M18 25C22.5 16 27.5 12 32 12C30.2 16 29.4 20.5 29.2 25.2C25.5 24.1 21.5 24.2 18 25Z" fill="#66b9eb" opacity="0.72"/>
  <path d="M17 28L27 42M26 27L30 41M38 27L34 41M47 28L37 42" stroke="#536b8d" stroke-width="1.5" stroke-linecap="round" fill="none"/>
  <rect x="23" y="40" width="18" height="13" rx="6.5" fill="#172234"/>
  <circle cx="28.5" cy="46.5" r="1.9" fill="#f7fbff"/>
  <circle cx="35.5" cy="46.5" r="1.9" fill="#f7fbff"/>
</svg>
`,
  'listening.svg': `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64" width="64" height="64">
  <circle cx="32" cy="32" r="29" fill="#e8f6ff" stroke="#85cdf5" stroke-width="2"/>
  <path d="M9 17A14 14 0 0 0 9 33M55 17A14 14 0 0 1 55 33" stroke="#205de8" stroke-width="2.2" stroke-linecap="round" fill="none" opacity="0.78"/>
  <path d="M12 27C13.5 15.5 21.5 9.5 32 9.5S50.5 15.5 52 27C47.8 23.6 43.8 24 40 27C36 23.8 28 23.8 24 27C20.2 24 16.2 23.6 12 27Z" fill="#1978e5"/>
  <path d="M20 24C23.5 15.5 28 11.5 32 11.5C30.4 15.5 29.7 20 29.5 24.4C26 23.3 22.8 23.3 20 24Z" fill="#8ce0ff" opacity="0.8"/>
  <path d="M18 27L27 40M27 26L30 40M37 26L34 40M46 27L37 40" stroke="#3c628d" stroke-width="1.5" stroke-linecap="round" fill="none"/>
  <rect x="22" y="39" width="20" height="14" rx="7" fill="#13253f"/>
  <ellipse cx="28" cy="45.5" rx="2.1" ry="2.6" fill="#7be0ff"/>
  <ellipse cx="36" cy="45.5" rx="2.1" ry="2.6" fill="#7be0ff"/>
  <path d="M29.5 50Q32 51.6 34.5 50" stroke="#7be0ff" stroke-width="1.6" stroke-linecap="round" fill="none"/>
</svg>
`,
  'thinking.svg': `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64" width="64" height="64">
  <circle cx="32" cy="32" r="29" fill="#eff1ff" stroke="#b9c3f8" stroke-width="2"/>
  <circle cx="24" cy="11" r="2.2" fill="#4f5ee8" opacity="0.55"/>
  <circle cx="32" cy="8.5" r="2.6" fill="#205de8"/>
  <circle cx="40" cy="11" r="2.2" fill="#66b9eb" opacity="0.8"/>
  <g transform="rotate(-5 32 30)">
    <path d="M12 30C13.5 19.5 21.5 14 32 14S50.5 19.5 52 30C47.8 26.8 43.8 27.1 40 30C36 26.8 28 26.8 24 30C20.2 27.1 16.2 26.8 12 30Z" fill="#354ce0"/>
    <path d="M19 27.5C23 19.5 27.8 16 32 16C30.4 19.8 29.7 23.6 29.5 27.6C26 26.7 22.3 26.7 19 27.5Z" fill="#92b6ff" opacity="0.72"/>
    <path d="M18 30L27 42M27 29L30 42M37 29L34 42M46 30L37 42" stroke="#536593" stroke-width="1.5" stroke-linecap="round" fill="none"/>
  </g>
  <rect x="23" y="40" width="18" height="13" rx="6.5" fill="#172234"/>
  <circle cx="28.5" cy="45" r="1.8" fill="#c7d8ff"/>
  <circle cx="35.5" cy="45" r="1.8" fill="#c7d8ff"/>
  <path d="M29 49.5H35" stroke="#8fb3ff" stroke-width="1.6" stroke-linecap="round"/>
</svg>
`,
  'acting.svg': `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64" width="64" height="64">
  <circle cx="32" cy="32" r="29" fill="#fff2eb" stroke="#ffc2a8" stroke-width="2"/>
  <path d="M9 36H17M11 42H16" stroke="#ff6b3d" stroke-width="2" stroke-linecap="round" opacity="0.72"/>
  <g transform="rotate(9 33 28)">
    <path d="M12 27C14 16 22 10 33 10S51.5 16 53 27C48.6 23.8 44.5 24.2 40.6 27C36.4 23.8 28.4 23.8 24.4 27C20.4 24.2 16.4 23.8 12 27Z" fill="#ff5431"/>
    <path d="M19 24.2C23.4 15.8 28.4 12 33 12C31.2 16 30.5 20.2 30.3 24.5C26.5 23.5 22.8 23.5 19 24.2Z" fill="#ffb435" opacity="0.88"/>
    <path d="M18 27L28 40M27 26L31 40M38 26L35 40M47 27L38 40" stroke="#7d4a3d" stroke-width="1.5" stroke-linecap="round" fill="none"/>
  </g>
  <rect x="24" y="39" width="18" height="13" rx="6.5" fill="#172234"/>
  <path d="M27.5 44.5L30.5 45.8L27.5 47.2M36.5 44.5L39.5 45.8L36.5 47.2" stroke="#ffd27d" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" fill="none"/>
</svg>
`,
  'waiting.svg': `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64" width="64" height="64">
  <circle cx="32" cy="32" r="29" fill="#fff8e6" stroke="#f5d17a" stroke-width="2"/>
  <path d="M12 28C13.5 17 21.5 11 32 11S50.5 17 52 28C47.8 24.6 43.8 25 40 28C36 24.8 28 24.8 24 28C20.2 25 16.2 24.6 12 28Z" fill="#d9820b"/>
  <path d="M19 25.2C23 17 27.8 13 32 13C30.4 17 29.7 21 29.5 25.3C26 24.3 22.3 24.3 19 25.2Z" fill="#ffd873" opacity="0.88"/>
  <path d="M18 28L27 40M27 27L30 40M37 27L34 40M46 28L37 40" stroke="#7d6433" stroke-width="1.5" stroke-linecap="round" fill="none"/>
  <rect x="22" y="39" width="20" height="14" rx="7" fill="#172234"/>
  <rect x="27.5" y="43" width="3" height="6" rx="1.5" fill="#ffd666"/>
  <rect x="33.5" y="43" width="3" height="6" rx="1.5" fill="#ffd666"/>
</svg>
`,
  'success.svg': `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64" width="64" height="64">
  <circle cx="32" cy="32" r="29" fill="#e9faf2" stroke="#8be0b8" stroke-width="2"/>
  <path d="M11 26C12.8 15 21 9 32 9S51.2 15 53 26C48.5 22.6 44.3 23 40.3 26C36.1 22.7 27.9 22.7 23.7 26C19.7 23 15.5 22.6 11 26Z" fill="#158f63"/>
  <path d="M18.5 23.2C22.8 15 27.6 11 32 11C30.3 15 29.5 19.2 29.3 23.4C25.8 22.4 22 22.4 18.5 23.2Z" fill="#6ee7b7" opacity="0.85"/>
  <path d="M17.5 26L27 39M26.5 25L30 39M37.5 25L34 39M46.5 26L37 39" stroke="#35725c" stroke-width="1.5" stroke-linecap="round" fill="none"/>
  <rect x="22" y="38" width="20" height="14" rx="7" fill="#132b24"/>
  <path d="M27.5 45.2L30.8 48.3L37 42.2" stroke="#6ee7b7" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round" fill="none"/>
</svg>
`,
  'error.svg': `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64" width="64" height="64">
  <circle cx="32" cy="32" r="29" fill="#fff0f0" stroke="#f6a7a7" stroke-width="2"/>
  <g transform="rotate(-11 32 28)">
    <path d="M12 28C13.5 17.5 21.5 12 32 12S50.5 17.5 52 28C47.8 24.8 43.8 25.1 40 28C36 24.8 28 24.8 24 28C20.2 25.1 16.2 24.8 12 28Z" fill="#d93838"/>
    <path d="M19 25.5C23 17.6 27.8 14 32 14C30.4 17.8 29.7 21.6 29.5 25.6C26 24.7 22.3 24.7 19 25.5Z" fill="#ff9e8a" opacity="0.8"/>
    <path d="M18 28L27 40M27 27L30 40M37 27L34 40M46 28L37 40" stroke="#854343" stroke-width="1.5" stroke-linecap="round" fill="none"/>
  </g>
  <rect x="22" y="39" width="20" height="14" rx="7" fill="#2c1418"/>
  <path d="M32 42.2V46.6" stroke="#ff8a80" stroke-width="2.4" stroke-linecap="round"/>
  <circle cx="32" cy="49.7" r="1.4" fill="#ff8a80"/>
</svg>
`,
  'sleeping.svg': `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64" width="64" height="64">
  <circle cx="32" cy="32" r="29" fill="#edf1f7" stroke="#ccd5e3" stroke-width="2"/>
  <path d="M18 33C20.5 24 25.8 20.5 32 20.5S43.5 24 46 33C42.2 30.8 37.8 30.8 32 32.5C26.2 30.8 21.8 30.8 18 33Z" fill="#6d7f9c"/>
  <path d="M23 31.2C25.5 25.2 28.8 22.5 32 22.5C30.8 25.4 30.2 28.2 30.1 31.2C27.5 30.5 25.1 30.6 23 31.2Z" fill="#9eb0cc" opacity="0.72"/>
  <path d="M22 33L27 41M42 33L37 41" stroke="#7c8ca6" stroke-width="1.4" stroke-linecap="round" fill="none"/>
  <rect x="23" y="39" width="18" height="13" rx="6.5" fill="#2b384d"/>
  <path d="M26.8 45.8Q28.8 47.4 30.8 45.8M33.2 45.8Q35.2 47.4 37.2 45.8" stroke="#c3d0e5" stroke-width="1.6" stroke-linecap="round" fill="none"/>
  <path d="M43 16H49L43.5 22H49.5" stroke="#6d7f9c" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" fill="none"/>
</svg>
`,
})
