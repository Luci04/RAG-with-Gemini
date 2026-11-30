import { Suspense } from "react"
import { ExplainView } from "../components/explain-view"

export default function ExplainPage() {
  return (
    <Suspense
      fallback={
        <div className="flex h-full items-center justify-center text-sm text-gray-400">
          Loading…
        </div>
      }
    >
      <ExplainView />
    </Suspense>
  )
}
