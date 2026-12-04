-- Make customer division optional while keeping the existing server-authoritative RPC signatures stable.
-- Delivery area is inferred conservatively from the full address if no division is supplied.
ALTER TABLE public.customer_addresses ALTER COLUMN division DROP NOT NULL;

CREATE OR REPLACE FUNCTION public.create_guest_cod_order(
  p_product_id UUID,
  p_variant_id UUID,
  p_quantity INTEGER,
  p_checkout_request_id UUID,
  p_customer_name TEXT,
  p_customer_phone TEXT,
  p_customer_email TEXT,
  p_division TEXT,
  p_district TEXT,
  p_area TEXT,
  p_address TEXT,
  p_postal_code TEXT,
  p_notes TEXT
)
RETURNS TABLE(order_id UUID, order_number VARCHAR, created_new BOOLEAN)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_product_name VARCHAR(255);
  v_product_published BOOLEAN;
  v_warranty_policy TEXT;
  v_variant_sku VARCHAR(100);
  v_variant_title VARCHAR(255);
  v_variant_active BOOLEAN;
  v_variant_price NUMERIC(10,2);
  v_variant_compare_at_price NUMERIC(10,2);
  v_stock_quantity INTEGER;
  v_customer_id UUID;
  v_order_id UUID;
  v_order_number VARCHAR(50);
  v_delivery_config JSONB;
  v_delivery_zone VARCHAR(50);
  v_delivery_charge NUMERIC(10,2);
  v_subtotal NUMERIC(10,2);
  v_discount_total NUMERIC(10,2);
  v_grand_total NUMERIC(10,2);
  v_existing_order RECORD;
BEGIN
  IF p_checkout_request_id IS NULL THEN
    RAISE EXCEPTION 'CHECKOUT_REQUEST_REQUIRED';
  END IF;
  IF p_quantity IS NULL OR p_quantity < 1 OR p_quantity > 10 THEN
    RAISE EXCEPTION 'INVALID_QUANTITY';
  END IF;
  IF NULLIF(btrim(p_customer_name), '') IS NULL
     OR NULLIF(btrim(p_customer_phone), '') IS NULL
     OR NULLIF(btrim(p_district), '') IS NULL
     OR NULLIF(btrim(p_area), '') IS NULL
     OR NULLIF(btrim(p_address), '') IS NULL THEN
    RAISE EXCEPTION 'MISSING_CUSTOMER_OR_DELIVERY_DETAILS';
  END IF;

  -- Serializes repeated submissions for the same client-generated request ID.
  PERFORM pg_advisory_xact_lock(hashtext(p_checkout_request_id::text));

  SELECT orders.id, orders.order_number
    INTO v_existing_order
    FROM public.orders AS orders
    WHERE orders.checkout_request_id = p_checkout_request_id;

  IF FOUND THEN
    RETURN QUERY SELECT v_existing_order.id, v_existing_order.order_number, FALSE;
    RETURN;
  END IF;

  -- Locks the selected variant to prevent concurrent orders from overselling it.
  SELECT
    product.name,
    product.is_published,
    product.warranty_policy,
    variant.sku,
    variant.variant_title,
    variant.is_active,
    variant.price,
    variant.compare_at_price,
    variant.stock_quantity
  INTO
    v_product_name,
    v_product_published,
    v_warranty_policy,
    v_variant_sku,
    v_variant_title,
    v_variant_active,
    v_variant_price,
    v_variant_compare_at_price,
    v_stock_quantity
  FROM public.products AS product
  INNER JOIN public.product_variants AS variant ON variant.product_id = product.id
  WHERE product.id = p_product_id
    AND variant.id = p_variant_id
  FOR UPDATE OF variant;

  IF NOT FOUND OR v_product_published IS NOT TRUE OR v_variant_active IS NOT TRUE THEN
    RAISE EXCEPTION 'PRODUCT_UNAVAILABLE';
  END IF;
  IF v_stock_quantity < p_quantity THEN
    RAISE EXCEPTION 'INSUFFICIENT_STOCK';
  END IF;

  SELECT value
    INTO v_delivery_config
    FROM public.settings
    WHERE key = 'delivery_charges';

  IF v_delivery_config IS NULL THEN
    RAISE EXCEPTION 'DELIVERY_SETTINGS_UNAVAILABLE';
  END IF;

  IF lower(COALESCE(NULLIF(btrim(p_division), ''), '')) IN ('dhaka', 'ঢাকা')
     OR (NULLIF(btrim(p_division), '') IS NULL AND (
       position('ঢাকা' in COALESCE(p_address, '')) > 0
       OR COALESCE(p_address, '') ~* '(^|[^[:alnum:]])dhaka([^[:alnum:]]|$)'
     )) THEN
    v_delivery_zone := 'dhaka';
    v_delivery_charge := NULLIF(v_delivery_config ->> 'dhaka', '')::NUMERIC;
  ELSE
    v_delivery_zone := 'outside_dhaka';
    v_delivery_charge := NULLIF(v_delivery_config ->> 'outside_dhaka', '')::NUMERIC;
  END IF;

  IF v_delivery_charge IS NULL OR v_delivery_charge < 0 THEN
    RAISE EXCEPTION 'DELIVERY_SETTINGS_UNAVAILABLE';
  END IF;

  v_subtotal := v_variant_price * p_quantity;
  v_discount_total := GREATEST(COALESCE(v_variant_compare_at_price, v_variant_price) - v_variant_price, 0) * p_quantity;
  v_grand_total := v_subtotal + v_delivery_charge;
  v_order_number := 'SG-' || to_char(now() AT TIME ZONE 'Asia/Dhaka', 'YYYYMMDD') || '-' || upper(substr(replace(extensions.uuid_generate_v4()::text, '-', ''), 1, 8));

  INSERT INTO public.customers (full_name, phone, email)
  VALUES (btrim(p_customer_name), btrim(p_customer_phone), NULLIF(btrim(p_customer_email), ''))
  RETURNING id INTO v_customer_id;

  INSERT INTO public.customer_addresses (customer_id, division, district, area, address, postal_code, is_default)
  VALUES (
    v_customer_id,
    NULLIF(btrim(p_division), ''),
    COALESCE(NULLIF(btrim(p_district), ''), 'ঠিকানায় উল্লেখিত'),
    COALESCE(NULLIF(btrim(p_area), ''), 'ঠিকানায় উল্লেখিত'),
    btrim(p_address),
    NULLIF(btrim(p_postal_code), ''),
    TRUE
  );

  INSERT INTO public.orders (
    order_number,
    customer_id,
    checkout_request_id,
    subtotal,
    discount_total,
    delivery_charge,
    grand_total,
    payment_method,
    payment_status,
    order_status,
    delivery_zone,
    shipping_address,
    shipping_area,
    shipping_division,
    shipping_district,
    shipping_postal_code,
    customer_name_snapshot,
    customer_phone_snapshot,
    customer_email_snapshot,
    notes,
    tracking_token
  )
  VALUES (
    v_order_number,
    v_customer_id,
    p_checkout_request_id,
    v_subtotal,
    v_discount_total,
    v_delivery_charge,
    v_grand_total,
    'COD',
    'pending',
    'PENDING',
    v_delivery_zone,
    btrim(p_address),
    COALESCE(NULLIF(btrim(p_area), ''), 'ঠিকানায় উল্লেখিত'),
    NULLIF(btrim(p_division), ''),
    COALESCE(NULLIF(btrim(p_district), ''), 'ঠিকানায় উল্লেখিত'),
    NULLIF(btrim(p_postal_code), ''),
    btrim(p_customer_name),
    btrim(p_customer_phone),
    NULLIF(btrim(p_customer_email), ''),
    NULLIF(btrim(p_notes), ''),
    replace(extensions.uuid_generate_v4()::text, '-', '')
  )
  RETURNING id INTO v_order_id;

  INSERT INTO public.order_items (
    order_id,
    product_id,
    variant_id,
    sku,
    product_name_snapshot,
    variant_title_snapshot,
    unit_price,
    compare_at_price_snapshot,
    discount_amount,
    quantity,
    line_total,
    warranty_policy_snapshot
  )
  VALUES (
    v_order_id,
    p_product_id,
    p_variant_id,
    v_variant_sku,
    v_product_name,
    v_variant_title,
    v_variant_price,
    v_variant_compare_at_price,
    GREATEST(COALESCE(v_variant_compare_at_price, v_variant_price) - v_variant_price, 0) * p_quantity,
    p_quantity,
    v_subtotal,
    v_warranty_policy
  );

  UPDATE public.product_variants
  SET stock_quantity = stock_quantity - p_quantity,
      updated_at = NOW()
  WHERE id = p_variant_id;

  INSERT INTO public.stock_movements (variant_id, change_amount, movement_type, reference_id, notes)
  VALUES (p_variant_id, -p_quantity, 'SALE', v_order_id, 'Guest COD order ' || v_order_number);

  INSERT INTO public.order_status_history (order_id, previous_status, new_status, notes)
  VALUES (v_order_id, NULL, 'PENDING', 'Guest Cash on Delivery order created');

  RETURN QUERY SELECT v_order_id, v_order_number, TRUE;
END;
$$;

REVOKE ALL ON FUNCTION public.create_guest_cod_order(UUID, UUID, INTEGER, UUID, TEXT, TEXT, TEXT, TEXT, TEXT, TEXT, TEXT, TEXT, TEXT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.create_guest_cod_order(UUID, UUID, INTEGER, UUID, TEXT, TEXT, TEXT, TEXT, TEXT, TEXT, TEXT, TEXT, TEXT) TO service_role;

CREATE OR REPLACE FUNCTION public.create_guest_cod_cart_order(
  p_cart_id UUID,
  p_checkout_request_id UUID,
  p_customer_name TEXT,
  p_customer_phone TEXT,
  p_customer_email TEXT,
  p_division TEXT,
  p_district TEXT,
  p_area TEXT,
  p_address TEXT,
  p_postal_code TEXT,
  p_notes TEXT
)
RETURNS TABLE(order_id UUID, order_number VARCHAR, created_new BOOLEAN)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_existing RECORD;
  v_cart RECORD;
  v_item RECORD;
  v_customer_id UUID;
  v_order_id UUID;
  v_order_number VARCHAR(50);
  v_delivery_config JSONB;
  v_delivery_zone VARCHAR(50);
  v_delivery_charge NUMERIC(10,2);
  v_subtotal NUMERIC(10,2) := 0;
  v_discount_total NUMERIC(10,2) := 0;
  v_item_count INTEGER := 0;
BEGIN
  IF p_checkout_request_id IS NULL OR NULLIF(btrim(p_customer_name), '') IS NULL OR NULLIF(btrim(p_customer_phone), '') IS NULL OR NULLIF(btrim(p_address), '') IS NULL THEN
    RAISE EXCEPTION 'MISSING_CUSTOMER_OR_DELIVERY_DETAILS';
  END IF;
  PERFORM pg_advisory_xact_lock(hashtext(p_checkout_request_id::text));
  SELECT o.id, o.order_number INTO v_existing FROM public.orders AS o WHERE o.checkout_request_id = p_checkout_request_id;
  IF FOUND THEN RETURN QUERY SELECT v_existing.id, v_existing.order_number, FALSE; RETURN; END IF;
  SELECT id INTO v_cart FROM public.carts WHERE id = p_cart_id AND status = 'ACTIVE' AND expires_at > NOW() FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'CART_UNAVAILABLE'; END IF;
  SELECT value INTO v_delivery_config FROM public.settings WHERE key = 'delivery_charges';
  IF lower(COALESCE(NULLIF(btrim(p_division), ''), '')) IN ('dhaka', 'ঢাকা') OR (NULLIF(btrim(p_division), '') IS NULL AND ( position('ঢাকা' in COALESCE(p_address, '')) > 0 OR COALESCE(p_address, '') ~* '(^|[^[:alnum:]])dhaka([^[:alnum:]]|$)' )) THEN v_delivery_zone := 'dhaka'; v_delivery_charge := NULLIF(v_delivery_config ->> 'dhaka', '')::NUMERIC; ELSE v_delivery_zone := 'outside_dhaka'; v_delivery_charge := NULLIF(v_delivery_config ->> 'outside_dhaka', '')::NUMERIC; END IF;
  IF v_delivery_charge IS NULL OR v_delivery_charge < 0 THEN RAISE EXCEPTION 'DELIVERY_SETTINGS_UNAVAILABLE'; END IF;
  FOR v_item IN
    SELECT ci.quantity, pv.id AS variant_id, pv.sku, pv.variant_title, pv.price, pv.compare_at_price, pv.stock_quantity, pv.is_active, p.id AS product_id, p.name AS product_name, p.is_published, p.warranty_policy
    FROM public.cart_items ci
    INNER JOIN public.products p ON p.id = ci.product_id
    INNER JOIN public.product_variants pv ON pv.id = ci.variant_id AND pv.product_id = ci.product_id
    WHERE ci.cart_id = p_cart_id
    FOR UPDATE OF pv
  LOOP
    v_item_count := v_item_count + 1;
    IF v_item.is_published IS NOT TRUE OR v_item.is_active IS NOT TRUE THEN RAISE EXCEPTION 'PRODUCT_UNAVAILABLE'; END IF;
    IF v_item.stock_quantity < v_item.quantity THEN RAISE EXCEPTION 'INSUFFICIENT_STOCK'; END IF;
    v_subtotal := v_subtotal + (v_item.price * v_item.quantity);
    v_discount_total := v_discount_total + (GREATEST(COALESCE(v_item.compare_at_price, v_item.price) - v_item.price, 0) * v_item.quantity);
  END LOOP;
  IF v_item_count = 0 THEN RAISE EXCEPTION 'CART_EMPTY'; END IF;
  v_order_number := 'SG-' || to_char(NOW() AT TIME ZONE 'Asia/Dhaka', 'YYYYMMDD') || '-' || upper(substr(replace(extensions.uuid_generate_v4()::text, '-', ''), 1, 8));
  INSERT INTO public.customers (full_name, phone, email) VALUES (btrim(p_customer_name), btrim(p_customer_phone), NULLIF(btrim(p_customer_email), '')) RETURNING id INTO v_customer_id;
  INSERT INTO public.customer_addresses (customer_id, division, district, area, address, postal_code, is_default) VALUES (v_customer_id, NULLIF(btrim(p_division), ''), COALESCE(NULLIF(btrim(p_district), ''), 'ঠিকানায় উল্লেখিত'), COALESCE(NULLIF(btrim(p_area), ''), 'ঠিকানায় উল্লেখিত'), btrim(p_address), NULLIF(btrim(p_postal_code), ''), TRUE);
  INSERT INTO public.orders (order_number, customer_id, checkout_request_id, subtotal, discount_total, delivery_charge, grand_total, payment_method, payment_status, order_status, delivery_zone, shipping_address, shipping_area, shipping_division, shipping_district, shipping_postal_code, customer_name_snapshot, customer_phone_snapshot, customer_email_snapshot, notes, tracking_token) VALUES (v_order_number, v_customer_id, p_checkout_request_id, v_subtotal, v_discount_total, v_delivery_charge, v_subtotal + v_delivery_charge, 'COD', 'pending', 'PENDING', v_delivery_zone, btrim(p_address), COALESCE(NULLIF(btrim(p_area), ''), 'ঠিকানায় উল্লেখিত'), NULLIF(btrim(p_division), ''), COALESCE(NULLIF(btrim(p_district), ''), 'ঠিকানায় উল্লেখিত'), NULLIF(btrim(p_postal_code), ''), btrim(p_customer_name), btrim(p_customer_phone), NULLIF(btrim(p_customer_email), ''), NULLIF(btrim(p_notes), ''), replace(extensions.uuid_generate_v4()::text, '-', '')) RETURNING id INTO v_order_id;
  FOR v_item IN
    SELECT ci.quantity, pv.id AS variant_id, pv.sku, pv.variant_title, pv.price, pv.compare_at_price, p.id AS product_id, p.name AS product_name, p.warranty_policy
    FROM public.cart_items ci INNER JOIN public.products p ON p.id = ci.product_id INNER JOIN public.product_variants pv ON pv.id = ci.variant_id AND pv.product_id = ci.product_id WHERE ci.cart_id = p_cart_id FOR UPDATE OF pv
  LOOP
    INSERT INTO public.order_items (order_id, product_id, variant_id, sku, product_name_snapshot, variant_title_snapshot, unit_price, compare_at_price_snapshot, discount_amount, quantity, line_total, warranty_policy_snapshot) VALUES (v_order_id, v_item.product_id, v_item.variant_id, v_item.sku, v_item.product_name, v_item.variant_title, v_item.price, v_item.compare_at_price, GREATEST(COALESCE(v_item.compare_at_price, v_item.price) - v_item.price, 0) * v_item.quantity, v_item.quantity, v_item.price * v_item.quantity, v_item.warranty_policy);
    UPDATE public.product_variants SET stock_quantity = stock_quantity - v_item.quantity, updated_at = NOW() WHERE id = v_item.variant_id;
    INSERT INTO public.stock_movements (variant_id, change_amount, movement_type, reference_id, notes) VALUES (v_item.variant_id, -v_item.quantity, 'SALE', v_order_id, 'Guest COD cart order ' || v_order_number);
  END LOOP;
  INSERT INTO public.order_status_history (order_id, previous_status, new_status, notes) VALUES (v_order_id, NULL, 'PENDING', 'Guest Cash on Delivery cart order created');
  UPDATE public.carts SET status = 'CONVERTED', updated_at = NOW() WHERE id = p_cart_id;
  RETURN QUERY SELECT v_order_id, v_order_number, TRUE;
END;
$$;

REVOKE ALL ON FUNCTION public.create_guest_cod_cart_order(UUID, UUID, TEXT, TEXT, TEXT, TEXT, TEXT, TEXT, TEXT, TEXT, TEXT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.create_guest_cod_cart_order(UUID, UUID, TEXT, TEXT, TEXT, TEXT, TEXT, TEXT, TEXT, TEXT, TEXT) TO service_role;

NOTIFY pgrst, 'reload schema';
