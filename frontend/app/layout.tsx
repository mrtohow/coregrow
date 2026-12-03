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
    <html lang="en-GB" suppressHydrationWarning>
      <head>
        {/* apply the saved day / night theme before the first paint, so pages don't flash */}
        <script dangerouslySetInnerHTML={{ __html: `try{if(localStorage.getItem("cg-theme")==="light")document.documentElement.classList.add("light")}catch(e){}` }} />
      </head>
      <body><AppShell>{children}</AppShell></body>
    </html>
  );
}
