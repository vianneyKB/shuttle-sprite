import React from "react";
import { Helmet } from "react-helmet-async";
import { absoluteUrl, resolveSiteUrl } from "@/lib/siteUrl";

interface PageSeoProps {
  title: string;
  description: string;
  path: string;
}

// Resolved once, at module load: the origin and the base path cannot change
// without a reload. `VITE_SITE_URL` wins when the site has its own domain.
const SITE_URL = resolveSiteUrl({
  siteUrl: import.meta.env.VITE_SITE_URL,
  baseUrl: import.meta.env.BASE_URL,
  origin: typeof window === "undefined" ? undefined : window.location.origin,
});

export const PageSeo: React.FC<PageSeoProps> = ({ title, description, path }) => {
  const url = absoluteUrl(SITE_URL, path);
  return (
    <Helmet>
      <title>{title}</title>
      <meta name="description" content={description} />
      <link rel="canonical" href={url} />
      <meta property="og:title" content={title} />
      <meta property="og:description" content={description} />
      <meta property="og:url" content={url} />
      <meta name="twitter:title" content={title} />
      <meta name="twitter:description" content={description} />
    </Helmet>
  );
};
