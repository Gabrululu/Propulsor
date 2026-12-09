import { useEffect, useState } from "react";
import { useInstallPrompt } from "@/lib/pwa";
import { disablePush, enablePush, getPushState, type PushState } from "@/lib/push";

const PUSH_HELP: Record<PushState, string> = {
  unsupported: "Este navegador no permite avisos. Prueba con Chrome, o instala la app.",
  "needs-install": "En iPhone, primero agrega Propulsor a tu pantalla de inicio y ábrelo desde ahí.",
  denied: "Bloqueaste los avisos para este sitio. Actívalos en la configuración del navegador.",
  off: "Te avisamos cuando llegue dinero y lo separemos por ti.",
  on: "Recibirás un aviso en este dispositivo cada vez que separemos un ingreso.",
};

/** Install the app on the phone and turn notifications on, in Configuración. */
export default function AppAndNotifications({ userId }: { userId: string | undefined }) {
  const install = useInstallPrompt();
  const [push, setPush] = useState<PushState | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  useEffect(() => {
    getPushState().then(setPush).catch(() => setPush("unsupported"));
  }, []);

  const togglePush = async () => {
    if (!userId || busy) return;
    setBusy(true);
    setError("");
    try {
      setPush(push === "on" ? await disablePush() : await enablePush(userId));
    } catch {
      setError("No pudimos activar los avisos. Revisa tu conexión y vuelve a intentarlo.");
    } finally {
      setBusy(false);
    }
  };

  const canToggle = push === "on" || push === "off";

  return (
    <section className="bg-card-dark border border-pink-subtle rounded-sm p-6 mb-6 space-y-5">
      <h2 className="text-sm font-bold text-foreground uppercase tracking-wider">App y avisos</h2>

      <div className="flex items-center justify-between gap-4">
        <div>
          <p className="text-sm text-foreground">Instalar en tu celular</p>
          <p className="text-xs text-muted-foreground">
            {install.installed
              ? "Ya estás usando la app instalada ✓"
              : install.ios
                ? "En Safari, toca Compartir y luego «Agregar a inicio»."
                : install.canPrompt
                  ? "Ábrela desde tu pantalla de inicio, como cualquier app."
                  : "En Chrome, abre el menú ⋮ y elige «Instalar app» o «Agregar a pantalla de inicio»."}
          </p>
        </div>
        {!install.installed && install.canPrompt && (
          <button type="button" onClick={install.install} className="btn-pink text-xs py-2 px-4 rounded-sm min-h-11 shrink-0">
            Instalar
          </button>
        )}
      </div>

      <div className="flex items-center justify-between gap-4">
        <div>
          <p className="text-sm text-foreground" id="push-label">Avisos en este dispositivo</p>
          <p className="text-xs text-muted-foreground">{push ? PUSH_HELP[push] : "…"}</p>
        </div>
        {canToggle && (
          <button
            type="button"
            role="switch"
            aria-checked={push === "on"}
            aria-labelledby="push-label"
            onClick={togglePush}
            disabled={busy || !userId}
            className={`w-12 h-6 rounded-full transition-colors shrink-0 disabled:opacity-50 ${
              push === "on" ? "bg-primary" : "bg-muted"
            }`}
          >
            <div
              className={`w-5 h-5 rounded-full bg-foreground transition-transform ${
                push === "on" ? "translate-x-6" : "translate-x-0.5"
              }`}
            />
          </button>
        )}
      </div>
      {error && <p role="alert" className="text-xs font-mono text-destructive">{error}</p>}
    </section>
  );
}
