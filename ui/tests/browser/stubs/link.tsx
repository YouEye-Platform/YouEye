// next/link for the browser fixtures: a plain anchor.
import React from "react";
export default function Link({ href, children, prefetch: _prefetch, ...rest }: { href: string; children?: React.ReactNode; prefetch?: boolean } & React.AnchorHTMLAttributes<HTMLAnchorElement>) {
  return <a href={href} {...rest}>{children}</a>;
}
