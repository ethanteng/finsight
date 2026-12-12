"use client";
import BrandMark from '@/components/BrandMark';
import Link from 'next/link';
import { SocialLinks } from './SocialLinks';

export default function SiteFooter({ variant = 'default' }: { variant?: 'default' | 'auth' }) {
  if (variant === 'auth') {
    return (
      <footer className="border-t border-[#123c2f]/10 bg-[#ebe6da] py-8 text-[#123c2f]">
        <div className="mx-auto flex max-w-7xl flex-col items-center justify-between gap-5 px-5 sm:px-8 md:flex-row">
          <Link href="/" className="flex items-center gap-2.5 font-semibold tracking-tight transition hover:opacity-80">
            <span className="grid h-8 w-8 place-items-center rounded-[9px_9px_9px_2px] bg-[#102319] text-sm font-bold text-[#d9ff6f]">L</span>
            <span>Ask Linc</span>
          </Link>
          <nav className="flex flex-wrap items-center justify-center gap-x-5 gap-y-2 text-xs font-medium text-[#50695f]" aria-label="Account footer">
            <Link href="/how-we-protect-your-data" className="hover:text-[#123c2f]">Privacy &amp; Security</Link>
            <Link href="/vs/projectionlab" className="hover:text-primary transition-colors">
              vs ProjectionLab
            </Link>
            <Link href="/privacy" className="hover:text-[#123c2f]">Privacy</Link>
            <Link href="/terms" className="hover:text-[#123c2f]">Terms</Link>
            <Link href="/contact" className="hover:text-[#123c2f]">Contact</Link>
          </nav>
          <p className="text-center text-xs text-[#50695f] md:text-right">&copy; {new Date().getFullYear()} Ethan Teng Consulting LLC</p>
        </div>
      </footer>
    );
  }

  return (
    <footer className="bg-muted/50 py-12">
      <div className="max-w-7xl mx-auto px-4 sm:px-6 lg:px-8">
        <div className="flex flex-col md:flex-row justify-between items-center gap-5">
          <Link href="/" className="flex items-center space-x-2 hover:opacity-90 transition-opacity">
            <BrandMark size="sm" />
            <span className="text-lg font-bold gradient-text">Ask Linc</span>
          </Link>
          <div className="flex flex-wrap items-center justify-center md:justify-start gap-x-4 gap-y-1 md:gap-x-6 text-xs md:text-sm text-muted-foreground">
            <Link href="/pricing" className="hover:text-primary transition-colors">
              Pricing
            </Link>
            <Link href="/about" className="hover:text-primary transition-colors">
              About
            </Link>
            <Link href="/faq" className="hover:text-primary transition-colors">
              FAQ
            </Link>
            <Link href="/how-we-protect-your-data" className="hover:text-primary transition-colors">
              How We Protect Your Data
            </Link>
            <Link href="/vs/origin" className="hover:text-primary transition-colors">
              vs Origin
            </Link>
            <Link href="/vs/portfoliopilot" className="hover:text-primary transition-colors">
              vs PortfolioPilot
            </Link>
            <Link href="/vs/monarch" className="hover:text-primary transition-colors">
              vs Monarch
            </Link>
            <Link href="/vs/boldin" className="hover:text-primary transition-colors">
              vs Boldin
            </Link>
            <Link href="/privacy" className="hover:text-primary transition-colors">
              Privacy Policy
            </Link>
            <Link href="/terms" className="hover:text-primary transition-colors">
              Terms of Service
            </Link>
            <Link href="/contact" className="hover:text-primary transition-colors">
              Contact
            </Link>
          </div>
        </div>
        <div className="mt-8 pt-8 border-t border-border">
          <div className="flex flex-col md:flex-row justify-between items-center space-y-4 md:space-y-0">
            <p className="text-sm text-muted-foreground">
              &copy; {new Date().getFullYear()} Ask Linc. Self-directed financial planning for your next decision.
            </p>
            <SocialLinks
              className="flex flex-wrap items-center justify-center gap-0.5"
              linkClassName="grid h-11 w-11 place-items-center rounded-lg text-muted-foreground transition-colors hover:text-primary"
              iconClassName="h-[18px] w-[18px] fill-current"
            />
          </div>
        </div>
      </div>
    </footer>
  );
}
