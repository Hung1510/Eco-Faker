-- Multi-tenant SaaS schema in pg_dump style: enums, domains, composite keys, cycles, identity columns.
CREATE TYPE public.plan_tier AS ENUM ('free', 'pro', 'enterprise');
CREATE DOMAIN public.positive_money AS numeric(12,2) CHECK (VALUE >= 0);

CREATE TABLE public.tenants (
    id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    name character varying(120) NOT NULL,
    slug character varying(60) NOT NULL UNIQUE,
    tier public.plan_tier DEFAULT 'free'::public.plan_tier NOT NULL,
    owner_id bigint,
    created_at timestamp with time zone DEFAULT now() NOT NULL
);

CREATE TABLE public.users (
    id bigserial PRIMARY KEY,
    tenant_id bigint NOT NULL,
    first_name text NOT NULL,
    last_name text NOT NULL,
    email character varying(255) NOT NULL,
    role text DEFAULT 'member'::text NOT NULL,
    age smallint CHECK (age >= 18 AND age < 120),
    tags text[] DEFAULT '{}'::text[],
    last_ip inet,
    settings jsonb DEFAULT '{}'::jsonb NOT NULL,
    search tsvector,
    created_at timestamptz NOT NULL,
    updated_at timestamptz NOT NULL,
    deleted_at timestamptz,
    full_name text GENERATED ALWAYS AS ((first_name || ' '::text) || last_name) STORED,
    CONSTRAINT users_role_check CHECK (((role)::text = ANY ((ARRAY['member'::character varying, 'admin'::character varying, 'owner'::character varying])::text[]))),
    CONSTRAINT users_time_check CHECK (updated_at >= created_at AND (deleted_at IS NULL OR deleted_at >= created_at))
);
CREATE UNIQUE INDEX users_email_key ON public.users USING btree (tenant_id, lower((email)::text));
ALTER TABLE ONLY public.users ADD CONSTRAINT users_tenant_id_id_key UNIQUE (tenant_id, id);
ALTER TABLE ONLY public.users ADD CONSTRAINT users_tenant_fkey FOREIGN KEY (tenant_id) REFERENCES public.tenants(id) ON DELETE CASCADE;
ALTER TABLE ONLY public.tenants ADD CONSTRAINT tenants_owner_fkey FOREIGN KEY (owner_id) REFERENCES public.users(id);

CREATE TABLE public.projects (
    id uuid DEFAULT gen_random_uuid() PRIMARY KEY,
    tenant_id bigint NOT NULL REFERENCES public.tenants(id),
    lead_id bigint NOT NULL,
    parent_id uuid REFERENCES public.projects(id),
    name varchar(80) NOT NULL,
    code char(6) NOT NULL,
    starts_on date NOT NULL,
    ends_on date,
    UNIQUE (tenant_id, code),
    UNIQUE (tenant_id, id),
    CHECK (ends_on > starts_on),
    CHECK (char_length(code) = 6),
    FOREIGN KEY (tenant_id, lead_id) REFERENCES public.users (tenant_id, id)
);

CREATE TABLE public.project_members (
    tenant_id bigint NOT NULL,
    project_id uuid NOT NULL,
    user_id bigint NOT NULL,
    is_admin boolean DEFAULT false NOT NULL,
    PRIMARY KEY (project_id, user_id),
    FOREIGN KEY (tenant_id, project_id) REFERENCES public.projects (tenant_id, id),
    FOREIGN KEY (tenant_id, user_id) REFERENCES public.users (tenant_id, id)
);

CREATE TABLE public.follows (
    follower_id bigint NOT NULL REFERENCES public.users(id),
    followee_id bigint NOT NULL REFERENCES public.users(id),
    PRIMARY KEY (follower_id, followee_id),
    CHECK (follower_id <> followee_id)
);

CREATE TABLE public.user_profiles (
    user_id bigint PRIMARY KEY REFERENCES public.users(id),
    bio text,
    avatar_url varchar(200),
    birth_date date,
    working_hours interval,
    photo bytea
);

CREATE TABLE public.invoices (
    id serial PRIMARY KEY,
    tenant_id bigint NOT NULL REFERENCES public.tenants(id),
    number varchar(20) NOT NULL UNIQUE,
    status varchar(10) NOT NULL CHECK (status IN ('draft', 'open', 'paid', 'void')),
    subtotal public.positive_money NOT NULL,
    tax public.positive_money NOT NULL,
    total numeric(12,2) NOT NULL,
    issued_at timestamp without time zone NOT NULL,
    paid_at timestamp without time zone,
    CHECK (total = subtotal + tax),
    CHECK ((status = 'paid' AND paid_at IS NOT NULL) OR (status <> 'paid' AND paid_at IS NULL)),
    CHECK (paid_at >= issued_at)
);

CREATE TABLE public.invoice_lines (
    invoice_id integer NOT NULL REFERENCES public.invoices ON DELETE CASCADE,
    line_no integer NOT NULL CHECK (line_no > 0),
    description text NOT NULL,
    quantity integer NOT NULL CHECK (quantity BETWEEN 1 AND 100),
    unit_price numeric(10,2) NOT NULL CHECK (unit_price > 0),
    PRIMARY KEY (invoice_id, line_no)
);

CREATE TABLE public.audit_notes (id serial PRIMARY KEY, body text NOT NULL);

COPY public.audit_notes (id, body) FROM stdin;
0	it's; a (trap
\.
