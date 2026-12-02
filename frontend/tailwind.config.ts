import type { Config } from "tailwindcss";

export default {
  content: ["./app/**/*.{ts,tsx}", "./components/**/*.{ts,tsx}"],
  theme: {
    extend: {
      colors: {
        brand: { DEFAULT: "#1688FF", 50: "#EAF4FF", 300: "#6FB5FF", 400: "#3D9BFF", 500: "#1688FF", 600: "#0B6FD6", 700: "#0A56A6" },
        ink: { 950: "#07090D", 900: "#0B0F17", 850: "#0F141D", 800: "#131A25", 700: "#1B2431", 600: "#263142", 500: "#3A4659", 400: "#5B677A", 300: "#8A95A6", 200: "#B9C1CD", 100: "#E3E7ED", 50: "#F5F7FA" },
      },
      fontFamily: { sans: ["var(--font-sans)", "Inter", "system-ui", "sans-serif"], mono: ["ui-monospace", "SFMono-Regular", "monospace"] },
      keyframes: { "fade-in": { from: { opacity: "0", transform: "translateY(4px)" }, to: { opacity: "1", transform: "none" } } },
      animation: { "fade-in": "fade-in .25s ease-out both" },
    },
  },
  plugins: [],
} satisfies Config;
