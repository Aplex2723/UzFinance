-- Gastos fijos: un cobro que se repite cada mes el mismo día (crédito, renta, colegiatura, seguro…), por un número de pagos
-- o sin fin. Distinto de MSI: no nace de una compra ni de un estado de cuenta; lo da de alta la persona (app o MCP).
-- Cada cobro se vuelve un gasto real en dbo.transactions el día que toca (fixed_charge_id + fixed_seq), así cuenta en el mes correcto.
CREATE TABLE dbo.fixed_charges (
  id            INT IDENTITY(1,1) PRIMARY KEY,
  name          NVARCHAR(120) NOT NULL,
  amount_cents  BIGINT        NOT NULL,
  card_id       INT           NOT NULL CONSTRAINT fk_fixed_card REFERENCES dbo.cards(id),
  category_id   INT           NULL     CONSTRAINT fk_fixed_category REFERENCES dbo.categories(id) ON DELETE SET NULL,
  first_on      DATE          NOT NULL,  -- primer cobro; los siguientes, el mismo día de cada mes (o el último si no existe)
  n_total       SMALLINT      NULL,      -- número de pagos; NULL = sin fin (hasta que se termine)
  posted_count  SMALLINT      NOT NULL CONSTRAINT df_fixed_posted DEFAULT 0,  -- cobros ya procesados (registrados u omitidos por ser previos al alta)
  ended_on      DATE          NULL,      -- terminado a mano: no se registra ningún cobro posterior
  month_offset  TINYINT       NOT NULL CONSTRAINT df_fixed_offset DEFAULT 0,  -- 1 = se carga antes y corresponde al mes siguiente (p. ej. se domicilia el 31-dic por enero)
  notes         NVARCHAR(300) NULL,
  created_at    DATETIME2(0)  NOT NULL CONSTRAINT df_fixed_created DEFAULT SYSUTCDATETIME(),
  updated_at    DATETIME2(0)  NOT NULL CONSTRAINT df_fixed_updated DEFAULT SYSUTCDATETIME(),
  CONSTRAINT ck_fixed_amount CHECK (amount_cents > 0),
  CONSTRAINT ck_fixed_n CHECK (n_total IS NULL OR (n_total BETWEEN 1 AND 600)),
  CONSTRAINT ck_fixed_posted CHECK (posted_count >= 0),
  CONSTRAINT ck_fixed_offset CHECK (month_offset IN (0, 1))
);

-- Movimientos:
--   fixed_charge_id/fixed_seq  el cobro de un gasto fijo que lo generó.
--   is_fixed                   cuenta como gasto fijo (los generados, o los que marcas a mano).
--   off_budget                 "fuera de meta": cuenta en el mes pero no contra el tope de gasto variable (regalos, extraordinarios).
--   assigned_month             mes al que corresponde si es distinto al de la fecha de cargo (YYYY-MM).
--   orig_currency/orig_amount_cents/fx_rate/fee_cents  solo ingresos: monto original (p. ej. USD), tipo de cambio y comisión;
--                              amount_cents es el neto en MXN.
ALTER TABLE dbo.transactions ADD
  fixed_charge_id   INT           NULL,
  fixed_seq         SMALLINT      NULL,
  is_fixed          BIT           NOT NULL CONSTRAINT df_tx_is_fixed DEFAULT 0,
  off_budget        BIT           NOT NULL CONSTRAINT df_tx_off_budget DEFAULT 0,
  assigned_month    CHAR(7)       NULL,
  orig_currency     CHAR(3)       NULL,
  orig_amount_cents BIGINT        NULL,
  fx_rate           DECIMAL(12,6) NULL,
  fee_cents         BIGINT        NULL;

-- Tipos de movimiento: solo 'expense' cuenta en los totales de gasto (todas las consultas ya filtran kind='expense').
--   transfer = entre cuentas propias; saving = a ahorro/inversión (cajitas, CETES…); income = ingreso.
ALTER TABLE dbo.transactions DROP CONSTRAINT ck_tx_kind;
ALTER TABLE dbo.transactions ADD CONSTRAINT ck_tx_kind CHECK (kind IN ('expense','card_payment','transfer','saving','income'));

-- (EXEC: las columnas nuevas de transactions no existen aún al compilar el lote)
EXEC('ALTER TABLE dbo.transactions ADD CONSTRAINT fk_tx_fixed FOREIGN KEY (fixed_charge_id) REFERENCES dbo.fixed_charges(id) ON DELETE SET NULL');
-- Un cobro (gasto fijo, número de pago) se registra una sola vez aunque dos procesos lo intenten a la vez.
EXEC('CREATE UNIQUE INDEX uq_tx_fixed ON dbo.transactions (fixed_charge_id, fixed_seq) WHERE fixed_charge_id IS NOT NULL');
EXEC('ALTER TABLE dbo.transactions ADD CONSTRAINT ck_tx_assigned CHECK (assigned_month IS NULL OR assigned_month LIKE ''[12][0-9][0-9][0-9]-[01][0-9]'')');
-- Fecha con la que se agrupa por mes en resúmenes y analítica: el día 1 del mes asignado, o la fecha de cargo.
EXEC('ALTER TABLE dbo.transactions ADD budget_date AS (CASE WHEN assigned_month IS NULL THEN occurred_date ELSE DATEFROMPARTS(CAST(LEFT(assigned_month, 4) AS int), CAST(RIGHT(assigned_month, 2) AS int), 1) END) PERSISTED');
EXEC('CREATE INDEX ix_tx_budget ON dbo.transactions (budget_date) INCLUDE (amount_cents, card_id, category_id, kind, is_fixed, off_budget)');

-- Cuentas e instrumentos con saldo (banco, cajitas, CETES, efectivo), actualizados a mano o por el MCP.
CREATE TABLE dbo.accounts (
  id            INT IDENTITY(1,1) PRIMARY KEY,
  name          NVARCHAR(80)  NOT NULL,
  institution   NVARCHAR(80)  NULL,
  kind          VARCHAR(10)   NOT NULL CONSTRAINT ck_account_kind CHECK (kind IN ('banco','ahorro','inversion','efectivo')),
  balance_cents BIGINT        NOT NULL CONSTRAINT df_account_balance DEFAULT 0,
  as_of         DATE          NOT NULL,
  active        BIT           NOT NULL CONSTRAINT df_account_active DEFAULT 1,
  created_at    DATETIME2(0)  NOT NULL CONSTRAINT df_account_created DEFAULT SYSUTCDATETIME(),
  updated_at    DATETIME2(0)  NOT NULL CONSTRAINT df_account_updated DEFAULT SYSUTCDATETIME()
);

-- Una meta puede ligarse a una o varias cuentas: su "ahorrado" pasa a ser la suma de sus saldos.
CREATE TABLE dbo.goal_accounts (
  goal_id    INT NOT NULL CONSTRAINT fk_ga_goal REFERENCES dbo.savings_goals(id) ON DELETE CASCADE,
  account_id INT NOT NULL CONSTRAINT fk_ga_account REFERENCES dbo.accounts(id) ON DELETE CASCADE,
  CONSTRAINT pk_goal_accounts PRIMARY KEY (goal_id, account_id)
);
