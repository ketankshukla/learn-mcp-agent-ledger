import type { Metadata } from "next";
import { Geist, Geist_Mono } from "next/font/google";
import "./globals.css";

const geistSans = Geist({
  variable: "--font-geist-sans",
  subsets: ["latin"],
});

const geistMono = Geist_Mono({
  variable: "--font-geist-mono",
  subsets: ["latin"],
});

export const metadata: Metadata = {
  title: "mcp-agent-crew — one agent that hires help",
  description:
    "An MCP host whose agent can hire sub-agents: spawn_agent is runAgentLoop called recursively, every gated call bubbles to one human queue, and the eval suite says whether delegating was actually worth it.",
};

/**
 * Typed explicitly rather than with Next's generated `LayoutProps<"/">`, so
 * `npx tsc --noEmit` works on a fresh clone before anything has been built.
 * The generated types live in `.next/types`, which does not exist yet.
 */
export default function RootLayout({
  children,
}: {
  children: React.ReactNode;
}) {
  return (
    <html
      lang="en"
      className={`${geistSans.variable} ${geistMono.variable} antialiased`}
    >
      <body>{children}</body>
    </html>
  );
}
