-- Estructura (SIN DATOS) que se supone que tiene la base antes de 06_app_ventas.sql.
-- Copia de plan-migracion-supabase.md (2.2 y 2.3), 01_esquema.sql y 05_fv10.sql.
-- Solo la usa pruebas/sql-app.mjs en un Postgres en memoria. NO se corre en Supabase.

-- ============================================================
--  FELIPE VERGEL · Esquema de pedidos en Supabase
--  Escrito SOLO desde wompi-webhook.js (servidor).
--  El navegador NUNCA habla con estas tablas.
-- ============================================================

-- ── Tabla: clientes ───────────────────────────────────────────
create table if not exists public.clientes (
  id             uuid primary key default gen_random_uuid(),
  email          text not null unique,           -- llave natural
  nombre         text,
  telefono       text,
  documento      text,                           -- docId, informativo
  ciudad         text,
  departamento   text,
  direccion      text,
  codigo_postal  text,
  creado_en      timestamptz not null default now(),
  actualizado_en timestamptz not null default now()
);

create index if not exists idx_clientes_email    on public.clientes (lower(email));
create index if not exists idx_clientes_telefono on public.clientes (telefono);


-- ── Tabla: pedidos ────────────────────────────────────────────
create table if not exists public.pedidos (
  id                uuid primary key default gen_random_uuid(),

  -- Referencia FV-<epoch>-<5 alfanum>. UNIQUE = idempotencia gratis:
  -- si el webhook se dispara dos veces, el segundo insert no duplica.
  referencia        text not null unique,

  cliente_id        uuid references public.clientes(id) on delete set null,

  -- Copia congelada de los datos del cliente EN EL MOMENTO de la venta.
  cliente_nombre    text,
  cliente_email     text,
  cliente_telefono  text,
  cliente_documento text,

  -- Envío
  direccion         text,
  ciudad            text,
  departamento      text,
  codigo_postal     text,
  metodo_entrega    text,          -- 'domicilio' | 'bucaramanga'
  notas             text,

  -- Dinero (enteros, en pesos colombianos — NUNCA float)
  subtotal          integer not null default 0,
  descuento         integer not null default 0,
  codigo_descuento  text,
  envio             integer not null default 0,
  total             integer not null default 0,

  -- Pago
  metodo_pago       text,          -- 'wompi' | 'whatsapp'
  estado_pago       text not null default 'APPROVED',
  wompi_tx_id       text,
  wompi_status      text,

  -- Trazabilidad: de dónde vino este registro
  origen            text not null default 'webhook',
    -- 'webhook' | 'navegador' | 'migracion-sheet' | 'manual'

  -- Red de seguridad: el carrito crudo tal como llegó
  cart_raw          jsonb,
  -- El pedido completo tal como estaba en Netlify Blobs
  payload_raw       jsonb,

  creado_en         timestamptz not null default now(),
  fecha_pedido      timestamptz not null default now()
);

create index if not exists idx_pedidos_referencia on public.pedidos (referencia);
create index if not exists idx_pedidos_email      on public.pedidos (lower(cliente_email));
create index if not exists idx_pedidos_fecha      on public.pedidos (fecha_pedido desc);
create index if not exists idx_pedidos_cliente    on public.pedidos (cliente_id);
create index if not exists idx_pedidos_origen     on public.pedidos (origen);


-- ── Tabla: pedidos_items ──────────────────────────────────────
create table if not exists public.pedidos_items (
  id              uuid primary key default gen_random_uuid(),
  pedido_id       uuid not null references public.pedidos(id) on delete cascade,

  -- Datos COPIADOS del catálogo en el momento de la venta.
  producto_id     text,           -- p.id de products.js, ej 'lampara-caribe-brisa'
  sku             text,           -- ej 'LAM-002'
  nombre          text not null,
  color           text,

  cantidad        integer not null default 1,
  precio_unitario integer not null default 0,   -- pesos, entero
  precio_linea    integer not null default 0,   -- cantidad × precio_unitario

  creado_en       timestamptz not null default now()
);

create index if not exists idx_items_pedido   on public.pedidos_items (pedido_id);
create index if not exists idx_items_producto on public.pedidos_items (producto_id);
create index if not exists idx_items_sku      on public.pedidos_items (sku);


-- ── Trigger: mantener actualizado_en al día en clientes ───────
create or replace function public.tocar_actualizado_en()
returns trigger language plpgsql as $$
begin
  new.actualizado_en = now();
  return new;
end $$;

drop trigger if exists trg_clientes_actualizado on public.clientes;
create trigger trg_clientes_actualizado
  before update on public.clientes
  for each row execute function public.tocar_actualizado_en();

-- ============================================================
--  RLS · Cerrado por defecto.
-- ============================================================
alter table public.clientes      enable row level security;
alter table public.pedidos       enable row level security;
alter table public.pedidos_items enable row level security;

revoke all on public.clientes      from anon, authenticated;
revoke all on public.pedidos       from anon, authenticated;
revoke all on public.pedidos_items from anon, authenticated;

-- NO se crea ninguna política. Cero políticas = cero acceso público.
-- ============================================================
--  01_esquema.sql  ·  Felipe Vergel · Supabase como fuente de verdad
--  Proyecto: felipe-vergel-pedidos (ref pzfsljhbtorcffxlhajm)
-- ------------------------------------------------------------
--  Crea dos tablas nuevas: suscriptores y codigos_descuento.
--  Idempotente (IF NOT EXISTS): se puede correr dos veces sin daño.
--  NO toca clientes, pedidos ni pedidos_items. No hay DROP/DELETE/TRUNCATE.
--
--  Acceso: RLS habilitado y SIN políticas -> anon y authenticated no ven
--  nada por la API. Además se les revocan los permisos (igual que en
--  pedidos). Solo el servidor (service_role, en las funciones de Netlify)
--  lee y escribe. service_role NO tiene DELETE en estas tablas: el
--  servidor nunca borra suscriptores ni códigos (las bajas son baja=true).
-- ============================================================
begin;

-- ── suscriptores ────────────────────────────────────────────
create table if not exists public.suscriptores (
  id             uuid primary key default gen_random_uuid(),
  email          text not null unique
                 constraint suscriptores_email_minusculas
                 check (email = lower(btrim(email)) and email like '_%@_%'),
  nombre         text,
  origen         text not null default 'otro'
                 constraint suscriptores_origen_ok
                 check (origen in ('circulo', 'vip', 'compra', 'otro')),
  metodo         text
                 constraint suscriptores_metodo_ok
                 check (metodo is null or metodo in ('email', 'google')),
  creado_en      timestamptz not null default now(),
  actualizado_en timestamptz not null default now(),
  baja           boolean not null default false,
  es_prueba      boolean not null default false,
  notas          text
);
comment on table public.suscriptores is
  'Personas que dejaron su correo: Círculo (popup), /vip o compra. Reemplaza la pestaña Suscriptores de la hoja PAGINA WEB. origen = primer contacto (no se pisa).';
comment on column public.suscriptores.creado_en is 'Fecha original (hoja, hora de Colombia) o momento del registro.';
comment on column public.suscriptores.es_prueba is 'true = registro de prueba interna; excluir de conteos y envíos.';

create index if not exists idx_suscriptores_origen on public.suscriptores (origen);

do $$
begin
  if not exists (select 1 from pg_trigger
                 where tgname = 'trg_suscriptores_actualizado'
                   and tgrelid = 'public.suscriptores'::regclass) then
    create trigger trg_suscriptores_actualizado
      before update on public.suscriptores
      for each row execute function public.tocar_actualizado_en();
  end if;
end $$;

-- ── codigos_descuento ───────────────────────────────────────
create table if not exists public.codigos_descuento (
  codigo            text primary key
                    constraint codigos_formato check (codigo ~ '^FV(15|20)-[A-Z0-9]{7}$'),
  tipo              text not null
                    constraint codigos_tipo_ok check (tipo in ('FV15', 'FV20')),
  email             text
                    constraint codigos_email_minusculas check (email is null or email = lower(btrim(email))),
  creado_en         timestamptz not null default now(),
  usado             boolean not null default false,
  usado_en          timestamptz,
  referencia_pedido text,
  origen            text,
  constraint codigos_tipo_coincide check (left(codigo, 4) = tipo),
  constraint codigos_usado_coherente check (usado or (usado_en is null and referencia_pedido is null))
);
comment on table public.codigos_descuento is
  'Códigos de descuento. FV15 = Círculo histórico (15 %), FV20 = personal (20 % sobre lista, un uso). Se marcan usados solo cuando Wompi aprueba el pago (wompi-webhook).';

create index if not exists idx_codigos_email on public.codigos_descuento (email);
-- Un FV20 por correo (los FV15 históricos quedan como estaban).
create unique index if not exists uq_codigos_fv20_por_email
  on public.codigos_descuento (email) where tipo = 'FV20';

-- ── Seguridad ───────────────────────────────────────────────
alter table public.suscriptores      enable row level security;
alter table public.codigos_descuento enable row level security;

revoke all on public.suscriptores      from anon, authenticated;
revoke all on public.codigos_descuento from anon, authenticated;
revoke all on public.suscriptores      from service_role;
revoke all on public.codigos_descuento from service_role;
grant select, insert, update on public.suscriptores      to service_role;
grant select, insert, update on public.codigos_descuento to service_role;

commit;
-- ============================================================
--  05 · Código FV10 del Círculo (10 %)
--  Proyecto: felipe-vergel-pedidos (ref pzfsljhbtorcffxlhajm)
-- ------------------------------------------------------------
--  Permite el tipo FV10 en codigos_descuento y deja un solo FV10 por correo.
--  Idempotente: se puede correr dos veces sin daño. Todo en una transacción.
--  NO borra ni modifica ninguna fila: solo reemplaza las dos restricciones
--  CHECK (formato y tipo) por versiones que aceptan FV10 y crea un índice.
--  Los FV15 y FV20 existentes siguen cumpliendo exactamente igual.
--  (No ejecutado todavía: lo corre Ricardo/Claude con su orden, ANTES de
--   publicar el servidor nuevo.)
-- ============================================================
begin;

alter table public.codigos_descuento drop constraint if exists codigos_formato;
alter table public.codigos_descuento
  add constraint codigos_formato check (codigo ~ '^FV(10|15|20)-[A-Z0-9]{7}$');

alter table public.codigos_descuento drop constraint if exists codigos_tipo_ok;
alter table public.codigos_descuento
  add constraint codigos_tipo_ok check (tipo in ('FV10', 'FV15', 'FV20'));

-- Un FV10 por correo (igual que el FV20; los FV15 históricos quedan como estaban).
create unique index if not exists uq_codigos_fv10_por_email
  on public.codigos_descuento (email) where tipo = 'FV10';

comment on table public.codigos_descuento is
  'Códigos de descuento. FV10 = Círculo (10 % sobre lista, un uso, uno por correo), FV15 = Círculo histórico (15 %), FV20 = personal /vip (20 % sobre lista, un uso). Se marcan usados solo cuando Wompi aprueba el pago (wompi-webhook).';

commit;

-- Verificación (solo lectura):
--   select conname, pg_get_constraintdef(oid) from pg_constraint
--    where conrelid = 'public.codigos_descuento'::regclass and conname in ('codigos_formato','codigos_tipo_ok');
--   select indexname from pg_indexes where tablename = 'codigos_descuento' and indexname = 'uq_codigos_fv10_por_email';
