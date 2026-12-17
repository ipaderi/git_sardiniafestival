"use client";

import { useCallback, useState } from "react";

type Props = {
  src: string;
  alt: string;
  className: string;
  wrapperClassName?: string;
  loading?: "eager" | "lazy";
  fallback?: string;
};

function ImageWithState({ src, alt, className, wrapperClassName = "relative block size-full", loading = "lazy", fallback }: Props) {
  const [source, setSource] = useState(src);
  const [status, setStatus] = useState<"loading" | "loaded" | "error">("loading");
  const failed = useCallback(() => {
    if (fallback && source !== fallback) {
      setSource(fallback);
      setStatus("loading");
    } else {
      setStatus("error");
    }
  }, [fallback, source]);
  const checkCached = useCallback((image: HTMLImageElement | null) => {
    if (image?.complete) {
      if (image.naturalWidth > 0) setStatus("loaded");
      else failed();
    }
  }, [failed]);

  return <span className={wrapperClassName}>
    {status === "loading" && <span aria-hidden="true" className="absolute inset-0 overflow-hidden bg-[#c4ddda] motion-safe:animate-pulse">
      <span className="absolute inset-0 bg-gradient-to-br from-[#dce9e8] via-[#c4ddda] to-[#a9ceca]" />
    </span>}
    {status === "error" ? <span role="img" aria-label={alt} className="absolute inset-0 bg-[#dce9e8]" /> :
      <img key={source} ref={checkCached} src={source} alt={alt} loading={loading}
        onLoad={() => setStatus("loaded")} onError={failed}
        className={`${className} ${status === "loaded" ? "opacity-100" : "opacity-0"}`} />}
  </span>;
}

export function LoadingImage(props: Props) {
  return <ImageWithState key={props.src} {...props} />;
}
