import type { Metadata, Viewport } from "next";
import { AppShell } from "@/components/AppShell";
import "./globals.css";

export const metadata: Metadata = {
  title: "Coregrow AI",
  description: "Private AI workforce: research, content, design, video and publishing.",
  icons: { icon: "/logo-mark.svg" },
  robots: { index: false, follow: false },
};
export const viewport: Viewport = { themeColor: "#0B0F17", width: "device-width", initialScale: 1 };

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en-GB">
      <body><AppShell>{children}</AppShell></body>
    </html>
  );
}
