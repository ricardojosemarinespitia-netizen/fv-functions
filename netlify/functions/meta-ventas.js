// Cada 6 horas: ventas pagadas y autorizadas hacia Meta. La lógica está en lib/meta-capi.js.
import { enviarVentasMeta } from "./lib/meta-capi.js";
import { configSupabase } from "./lib/supabase-rest.js";

export default async () => {
  const r = await enviarVentasMeta({ db: configSupabase() });
  console.log("meta-ventas:", JSON.stringify(r));
};
export const config = { schedule: "15 */6 * * *" };
