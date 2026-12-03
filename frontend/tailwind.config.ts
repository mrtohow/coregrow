import type { Config } from "tailwindcss";

export default {
  content: ["./app/**/*.{ts,tsx}", "./components/**/*.{ts,tsx}"],
  theme: {
    extend: {
      colors: {
        brand: { DEFAULT: "#1688FF", 50: "#EAF4FF", 300: "rgb(var(--brand-300) / <alpha-value>)", 400: "rgb(var(--brand-400) / <alpha-value>)", 500: "#1688FF", 600: "#0B6FD6", 700: "#0A56A6" },
        ink: { 950: "rgb(var(--ink-950) / <alpha-value>)", 900: "rgb(var(--ink-900) / <alpha-value>)", 850: "rgb(var(--ink-850) / <alpha-value>)", 800: "rgb(var(--ink-800) / <alpha-value>)", 700: "rgb(var(--ink-700) / <alpha-value>)", 600: "rgb(var(--ink-600) / <alpha-value>)", 500: "rgb(var(--ink-500) / <alpha-value>)", 400: "rgb(var(--ink-400) / <alpha-value>)", 300: "rgb(var(--ink-300) / <alpha-value>)", 200: "rgb(var(--ink-200) / <alpha-value>)", 100: "rgb(var(--ink-100) / <alpha-value>)", 50: "rgb(var(--ink-50) / <alpha-value>)" },
      },
      fontFamily: { sans: ["var(--font-sans)", "Inter", "system-ui", "sans-serif"], mono: ["ui-monospace", "SFMono-Regular", "monospace"] },
      keyframes: { "fade-in": { from: { opacity: "0", transform: "translateY(4px)" }, to: { opacity: "1", transform: "none" } }, cgpop: { from: { transform: "scale(0.7)" }, to: { transform: "scale(1)" } } },
      animation: { "fade-in": "fade-in .25s ease-out both" },
    },
  },
  plugins: [],
} satisfies Config;
