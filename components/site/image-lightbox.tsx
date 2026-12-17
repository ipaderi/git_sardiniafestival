"use client";

import { useEffect, useRef, useState } from "react";
import { X } from "lucide-react";

type Props = {
  src: string;
  alt: string;
  locale: string;
  className: string;
  imageClassName: string;
  loading?: "eager" | "lazy";
};

export function ImageLightbox({ src, alt, locale, className, imageClassName, loading = "lazy" }: Props) {
  const dialog = useRef<HTMLDialogElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const [open, setOpen] = useState(false);
  const enlarge = locale === "en" ? "Enlarge image" : "Ingrandisci immagine";
  const close = locale === "en" ? "Close image" : "Chiudi immagine";

  useEffect(() => {
    if (!open) return;
    const previous = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    return () => { document.body.style.overflow = previous; };
  }, [open]);

  return <>
    <button
      ref={trigger}
      type="button"
      aria-label={`${enlarge}: ${alt}`}
      aria-haspopup="dialog"
      className={className}
      onClick={() => { dialog.current?.showModal(); setOpen(true); }}
    >
      <img src={src} alt={alt} loading={loading} className={imageClassName} />
    </button>
    <dialog
      ref={dialog}
      aria-label={alt}
      className="fixed inset-0 m-auto max-h-[92dvh] max-w-[94vw] overflow-visible border-0 bg-transparent p-0 text-white backdrop:bg-black/85"
      onClick={(event) => { if (event.target === event.currentTarget) dialog.current?.close(); }}
      onClose={() => { setOpen(false); trigger.current?.focus(); }}
    >
      <img src={src} alt={alt} className="max-h-[85dvh] max-w-[94vw] rounded-lg object-contain" />
      <button type="button" aria-label={close} onClick={() => dialog.current?.close()} className="focus-ring absolute right-2 top-2 flex size-10 items-center justify-center rounded-full bg-black/75 text-white hover:bg-black">
        <X size={22} aria-hidden />
      </button>
    </dialog>
  </>;
}
