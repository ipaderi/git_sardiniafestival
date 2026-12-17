import type { ComponentProps } from "react";

function Block({ className = "", ...props }: ComponentProps<"div">) {
  return <div {...props} className={`rounded-lg bg-[#dce9e8] ${className}`} />;
}

function CardSkeleton() {
  return <div className="overflow-hidden rounded-2xl border border-slate-200 bg-white">
    <Block className="aspect-[1.52/1] rounded-none bg-[#c4ddda]" />
    <div className="space-y-3 p-4">
      <Block className="h-3 w-1/4" />
      <Block className="h-5 w-4/5" />
      <Block className="h-3 w-1/2" />
      <div className="border-t border-slate-100 pt-4"><Block className="h-4 w-1/3" /></div>
    </div>
  </div>;
}

export function LoadingSkeleton({ variant }: { variant: "events" | "detail" | "site" | "dashboard" }) {
  return <main aria-busy="true" aria-label="Caricamento / Loading" className="min-h-[65vh] bg-[#f6f7f4]">
    <div aria-hidden="true" className="motion-safe:animate-pulse">
      {variant === "detail" ? <div className="mx-auto max-w-7xl px-5 py-8 lg:px-8">
        <Block className="mb-6 h-4 w-32" />
        <div className="grid gap-8 lg:grid-cols-[1.3fr_.7fr]">
          <div>
            <Block className="aspect-[1.85/1] rounded-3xl bg-[#c4ddda]" />
            <Block className="mt-7 h-3 w-28" />
            <Block className="mt-3 h-10 w-3/4" />
            <div className="mt-6 grid gap-3 sm:grid-cols-2">{[0, 1].map((i) => <Block key={i} className="h-20 rounded-2xl" />)}</div>
            <Block className="mt-8 h-5 w-40" />
            {[0, 1, 2].map((i) => <Block key={i} className="mt-3 h-4 w-full" />)}
          </div>
          <Block className="hidden h-64 rounded-3xl lg:block" />
        </div>
      </div> : variant === "dashboard" ? <div className="mx-auto max-w-5xl px-5 py-10">
        <Block className="h-3 w-28" /><Block className="mt-3 h-9 w-56" />
        <div className="mt-8 space-y-4 rounded-2xl border border-slate-200 bg-white p-6">
          <Block className="h-6 w-40" />
          {[0, 1, 2, 3].map((i) => <Block key={i} className="h-14 w-full" />)}
        </div>
      </div> : <>
        <div className="bg-[#082848] px-5 py-9 lg:px-8">
          <div className="mx-auto max-w-7xl space-y-3">
            <Block className="h-3 w-32 bg-[#29516a]" />
            <Block className="h-10 w-2/3 max-w-md bg-[#315c70]" />
            <Block className="h-4 w-3/4 max-w-lg bg-[#29516a]" />
          </div>
        </div>
        <div className="mx-auto max-w-[1500px] px-5 py-8 lg:px-8">
          <div className="mb-7 grid gap-3 rounded-2xl border border-slate-200 bg-white p-4 sm:grid-cols-2 xl:grid-cols-5">
            {[0, 1, 2, 3, 4].map((i) => <Block key={i} className="h-11" />)}
          </div>
          <Block className="mb-5 h-7 w-36" />
          <div className="grid items-start gap-8 lg:grid-cols-[1fr_.9fr]">
            <div className="grid gap-5 md:grid-cols-2">{[0, 1, 2, 3].map((i) => <CardSkeleton key={i} />)}</div>
            {variant === "events" && <Block className="hidden h-[380px] rounded-2xl lg:block" />}
          </div>
        </div>
      </>}
    </div>
  </main>;
}
