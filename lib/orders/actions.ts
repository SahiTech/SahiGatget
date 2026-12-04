'use server'

import 'server-only'

import { z } from 'zod'
import { after } from 'next/server'
import { createAdminClient } from '@/lib/supabase/admin'
import { normalizePhone } from '@/lib/orders/phone'
import { getDeliveryZoneForAddress, resolveDeliveryFieldsFromAddress } from '@/lib/orders/locations'
import { buildDeliveryZonesQuote } from '@/lib/orders/delivery-quote'
import { queueOrderConfirmationEmails } from '@/lib/email/service'
import { markCheckoutSession, recordCommerceEvent, recordPurchaseOnce } from '@/lib/analytics/events'
import { assessCustomerRisk } from '@/lib/risk/service'
import { paymentRequirementForRiskAction } from '@/lib/payments/service'
import { getPaymentsForOrder, initiatePaymentForOrder, paymentProviderForPaymentRequirement, PaymentError, verifyPaymentProvider } from '@/lib/payments/service'
import {
  guestOrderInputSchema,
  orderQuoteInputSchema,
  orderSelectionSchema,
  trackingLookupSchema,
  type GuestOrderInput,
  type OrderSuccessSummary,
  type Quote,
  type DeliveryZonesQuote,
  type TrackingSummary,
} from '@/lib/orders/schema'

type ActionResult<T> = { ok: true; data: T } | { ok: false; message: string; fieldErrors?: Record<string, string>; quote?: Quote }

type VariantRow = {
  id: string
  product_id: string
  sku: string
  variant_title: string
  color: string | null
  price: number | string
  compare_at_price: number | string | null
  stock_quantity: number
  is_active: boolean
  product: { id: string; name: string; is_published: boolean; warranty_policy: string; product_images: Array<{ image_url: string; variant_id: string | null; is_primary: boolean; sort_order: number }> } | null
}

type SettingsRow = { key: string; value: unknown }

function fieldErrors(error: { issues: Array<{ path: PropertyKey[]; message: string }> }) {
  return Object.fromEntries(error.issues.map((issue) => [String(issue.path[0] ?? 'form'), issue.message]))
}

function numeric(value: unknown) {
  const parsed = Number(value)
  return Number.isFinite(parsed) ? parsed : null
}

function deliveryForDivision(division: string | null | undefined, settings: SettingsRow[], address = '') {
  const config = settings.find((setting) => setting.key === 'delivery_charges')?.value
  const delivery = (config && typeof config === 'object' ? config : {}) as Record<string, unknown>
  const deliveryZone = getDeliveryZoneForAddress(division, address)
  const deliveryCharge = numeric(delivery[deliveryZone])
  if (deliveryCharge === null || deliveryCharge < 0) throw new Error('Delivery configuration is unavailable.')
  return { deliveryZone, deliveryCharge }
}

type VariantQuoteContext = {
  variant: VariantRow
  settings: SettingsRow[]
  imageUrl: string | null
  unitPrice: number
  compareAtPrice: number | null
  subtotal: number
  discountTotal: number
  quantity: number
}

async function loadVariantQuoteContext(selection: { productId: string; variantId: string; quantity: number }): Promise<VariantQuoteContext> {
  const admin = createAdminClient()
  const [variantResult, settingsResult] = await Promise.all([
    admin
      .from('product_variants')
      .select('id,product_id,sku,variant_title,ram,storage,color,price,compare_at_price,stock_quantity,is_active,product:products!inner(id,name,is_published,warranty_policy,product_images(image_url,variant_id,is_primary,sort_order))')
      .eq('id', selection.variantId)
      .eq('product_id', selection.productId)
      .maybeSingle(),
    admin.from('settings').select('key,value').eq('key', 'delivery_charges').limit(1),
  ])

  if (variantResult.error || !variantResult.data) throw new Error('This product variant is no longer available.')
  if (settingsResult.error) throw new Error('Delivery configuration is unavailable.')

  const variant = variantResult.data as unknown as VariantRow
  if (!variant.is_active || !variant.product?.is_published) throw new Error('This product is not currently available to order.')

  const variantImages = (variant.product?.product_images ?? [])
    .filter((image) => image.variant_id === variant.id)
    .sort((a, b) => Number(b.is_primary) - Number(a.is_primary) || a.sort_order - b.sort_order)
  const imageUrl = variantImages[0]?.image_url ?? ((variant.product?.product_images ?? []).find((image) => image.is_primary)?.image_url ?? null)
  const unitPrice = numeric(variant.price)
  const compareAtPrice = variant.compare_at_price === null ? null : numeric(variant.compare_at_price)
  if (unitPrice === null || unitPrice < 0) throw new Error('The selected variant has no valid selling price.')

  return {
    variant,
    settings: (settingsResult.data ?? []) as SettingsRow[],
    imageUrl,
    unitPrice,
    compareAtPrice,
    subtotal: unitPrice * selection.quantity,
    discountTotal: Math.max((compareAtPrice ?? unitPrice) - unitPrice, 0) * selection.quantity,
    quantity: selection.quantity,
  }
}

function quoteFromContext(context: VariantQuoteContext, division: string | null | undefined, address = ''): Quote {
  const { variant } = context
  const product = variant.product
  if (!product) throw new Error('This product is no longer available.')
  const { deliveryZone, deliveryCharge } = deliveryForDivision(division, context.settings, address)
  return {
    productName: product.name,
    variantTitle: variant.variant_title,
    color: variant.color ?? null,
    imageUrl: context.imageUrl,
    sku: variant.sku,
    quantity: context.quantity,
    unitPrice: context.unitPrice,
    compareAtPrice: context.compareAtPrice,
    discountTotal: context.discountTotal,
    subtotal: context.subtotal,
    deliveryCharge,
    grandTotal: context.subtotal + deliveryCharge,
    deliveryZone,
    warrantyPolicy: product.warranty_policy,
    available: variant.stock_quantity >= context.quantity,
  }
}

async function loadVariantQuote(selection: { productId: string; variantId: string; quantity: number }, division: string | null | undefined, address = ''): Promise<Quote> {
  return quoteFromContext(await loadVariantQuoteContext(selection), division, address)
}

export async function quoteDeliveryZones(input: unknown): Promise<ActionResult<DeliveryZonesQuote>> {
  const parsed = orderSelectionSchema.safeParse(input)
  if (!parsed.success) return { ok: false, message: 'সঠিক পণ্য ও পরিমাণ নির্বাচন করুন।', fieldErrors: fieldErrors(parsed.error) }
  try {
    const context = await loadVariantQuoteContext(parsed.data)
    const dhaka = quoteFromContext(context, 'Dhaka')
    const outside = quoteFromContext(context, 'outside_dhaka')
    if (!dhaka.available || !outside.available) {
      return { ok: true, data: buildDeliveryZonesQuote(dhaka, { dhakaCharge: dhaka.deliveryCharge, outsideDhakaCharge: outside.deliveryCharge }) }
    }
    return {
      ok: true,
      data: buildDeliveryZonesQuote(dhaka, {
        dhakaCharge: dhaka.deliveryCharge,
        outsideDhakaCharge: outside.deliveryCharge,
      }),
    }
  } catch (error) {
    return { ok: false, message: error instanceof Error ? error.message : 'মোট মূল্য হিসাব করা যায়নি। আবার চেষ্টা করুন।' }
  }
}

export async function loadOrderSuccessById(orderId: string): Promise<OrderSuccessSummary> {
  const admin = createAdminClient()
  const [{ data: order, error: orderError }, { data: items, error: itemsError }] = await Promise.all([
    admin
      .from('orders')
      .select('id,order_number,order_status,created_at,subtotal,discount_total,delivery_charge,grand_total,payment_method,customer_name_snapshot,customer_phone_snapshot,customer_email_snapshot,shipping_division,shipping_district,shipping_area,shipping_address,shipping_postal_code,notes')
      .eq('id', orderId)
      .maybeSingle(),
    admin
      .from('order_items')
      .select('product_name_snapshot,variant_title_snapshot,sku,quantity,unit_price,compare_at_price_snapshot,discount_amount,line_total,warranty_policy_snapshot')
      .eq('order_id', orderId)
      .order('created_at'),
  ])
  if (orderError || !order) throw new Error('Your order was created, but its confirmation could not be loaded. Please use order tracking.')
  if (itemsError) throw new Error('Your order was created, but its item summary could not be loaded. Please use order tracking.')

  const row = order as unknown as Record<string, unknown>
  return {
    orderId: String(row.id),
    orderNumber: String(row.order_number),
    customerName: String(row.customer_name_snapshot),
    customerEmail: row.customer_email_snapshot ? String(row.customer_email_snapshot) : null,
    phone: String(row.customer_phone_snapshot),
    status: String(row.order_status),
    createdAt: String(row.created_at),
    delivery: {
      division: String(row.shipping_division ?? ''),
      district: String(row.shipping_district ?? ''),
      area: String(row.shipping_area ?? ''),
      address: String(row.shipping_address),
      postalCode: row.shipping_postal_code ? String(row.shipping_postal_code) : null,
      notes: row.notes ? String(row.notes) : null,
      charge: Number(row.delivery_charge),
    },
    paymentMethod: 'COD',
    subtotal: Number(row.subtotal),
    discountTotal: Number(row.discount_total),
    grandTotal: Number(row.grand_total),
    items: ((items ?? []) as Array<Record<string, unknown>>).map((item) => ({
      productName: String(item.product_name_snapshot),
      variantTitle: String(item.variant_title_snapshot),
      sku: String(item.sku),
      quantity: Number(item.quantity),
      unitPrice: Number(item.unit_price),
      compareAtPrice: item.compare_at_price_snapshot === null ? null : Number(item.compare_at_price_snapshot),
      discountAmount: Number(item.discount_amount ?? 0),
      lineTotal: Number(item.line_total),
      warrantyPolicy: item.warranty_policy_snapshot ? String(item.warranty_policy_snapshot) : null,
    })),
  }
}

const prepareGuestCheckoutSchema = orderSelectionSchema.extend({ checkoutRequestId: z.string().uuid().optional(), source: z.enum(['QUICK_ORDER', 'LANDING_PAGE']).default('QUICK_ORDER') })

export async function prepareGuestCheckout(input: unknown): Promise<ActionResult<{ checkoutRequestId: string; redirectUrl: string }>> {
  const parsed = prepareGuestCheckoutSchema.safeParse(input)
  if (!parsed.success) return { ok: false, message: 'Please select a valid product option and quantity.', fieldErrors: fieldErrors(parsed.error) }

  try {
    const admin = createAdminClient()
    const { data, error } = await admin
      .from('product_variants')
      .select('id,product_id,sku,variant_title,price,stock_quantity,is_active,product:products!inner(id,name,is_published)')
      .eq('id', parsed.data.variantId)
      .eq('product_id', parsed.data.productId)
      .maybeSingle()

    if (error || !data) return { ok: false, message: 'This product option is no longer available.' }

    const variant = data as unknown as {
      id: string
      product_id: string
      sku: string
      variant_title: string
      price: number | string
      stock_quantity: number
      is_active: boolean
      product: { id: string; name: string; is_published: boolean } | null
    }

    if (!variant.is_active || !variant.product?.is_published) return { ok: false, message: 'This product is not currently available to order.' }
    if (variant.stock_quantity < parsed.data.quantity) return { ok: false, message: 'The selected quantity is no longer available.' }

    const checkoutRequestId = parsed.data.checkoutRequestId ?? crypto.randomUUID()
    const source = parsed.data.source
    const quoteSnapshot = {
      product_id: variant.product_id,
      variant_id: variant.id,
      product_name: variant.product.name,
      variant_title: variant.variant_title,
      sku: variant.sku,
      quantity: parsed.data.quantity,
      unit_price: numeric(variant.price),
    }

    // Do not make the customer wait for analytics/session persistence.
    // The checkout page and final order creation remain authoritative.
    after(() =>
      Promise.all([
        markCheckoutSession({ checkoutRequestId, source, status: 'STARTED', quoteSnapshot }),
        recordCommerceEvent({ eventId: `${checkoutRequestId}:started`, eventName: 'CHECKOUT_STARTED', sessionId: checkoutRequestId, metadata: { source, product_id: variant.product_id, variant_id: variant.id, quantity: parsed.data.quantity } }),
      ]).catch((error) => console.error('[checkout] session tracking failed', error)),
    )

    return {
      ok: true,
      data: {
        checkoutRequestId,
        redirectUrl: `/order?productId=${encodeURIComponent(variant.product_id)}&variantId=${encodeURIComponent(variant.id)}&quantity=${parsed.data.quantity}&checkoutRequestId=${encodeURIComponent(checkoutRequestId)}`,
      },
    }
  } catch (error) {
    console.error('[checkout] prepareGuestCheckout failed', error)
    return { ok: false, message: 'We could not start checkout right now. Please try again.' }
  }
}

export async function quoteGuestCodOrder(input: unknown): Promise<ActionResult<Quote>> {
  const parsed = orderQuoteInputSchema.safeParse(input)
  if (!parsed.success) return { ok: false, message: 'Please correct the highlighted details.', fieldErrors: fieldErrors(parsed.error) }
  try {
    const quote = await loadVariantQuote(parsed.data, parsed.data.division, parsed.data.address ?? '')
    if (!quote.available) return { ok: false, message: 'The selected quantity is no longer available. Please adjust your order and try again.' }
    void recordCommerceEvent({ eventId: `quote:${crypto.randomUUID()}`, eventName: 'CHECKOUT_QUOTED', metadata: { source: 'QUICK_ORDER', product_id: parsed.data.productId, variant_id: parsed.data.variantId, quantity: parsed.data.quantity, value: quote.grandTotal, delivery_charge: quote.deliveryCharge } }).catch(() => undefined)
    return { ok: true, data: quote }
  } catch (error) {
    return { ok: false, message: error instanceof Error ? error.message : 'Unable to calculate your order total right now.' }
  }
}

const guestOrderDraftSchema = z.object({
  productId: z.string().uuid(),
  variantId: z.string().uuid(),
  checkoutRequestId: z.string().uuid(),
  fullName: z.string().trim().max(120).optional().or(z.literal('')),
  phone: z.string().trim().max(32).optional().or(z.literal('')),
  email: z.string().trim().max(254).optional().or(z.literal('')),
  division: z.string().trim().max(80).optional().or(z.literal('')),
  district: z.string().trim().max(80).optional().or(z.literal('')),
  area: z.string().trim().max(100).optional().or(z.literal('')),
  address: z.string().trim().max(500).optional().or(z.literal('')),
  postalCode: z.string().trim().max(20).optional().or(z.literal('')),
  notes: z.string().trim().max(500).optional().or(z.literal('')),
  quantity: z.coerce.number().int().min(1).max(10),
  stage: z.enum(['DETAILS_ENTERED', 'QUOTED']).default('DETAILS_ENTERED'),
})

export async function saveGuestOrderDraft(input: unknown): Promise<{ ok: boolean }> {
  const parsed = guestOrderDraftSchema.safeParse(input)
  if (!parsed.success) return { ok: false }
  const value = parsed.data
  const hasCustomerData = Boolean(value.fullName || value.phone || value.email || value.division || value.district || value.area || value.address || value.postalCode || value.notes)
  if (!hasCustomerData) return { ok: true }

  let quoteSnapshot: Record<string, unknown> = {
    product_id: value.productId,
    variant_id: value.variantId,
    quantity: value.quantity,
    full_name: value.fullName || null,
    division: value.division || null,
    district: value.district || null,
    area: value.area || null,
    address: value.address || null,
    postal_code: value.postalCode || null,
    notes: value.notes || null,
  }
  if (value.division || value.address) {
    try {
      const quote = await loadVariantQuote({ productId: value.productId, variantId: value.variantId, quantity: value.quantity }, value.division, value.address)
      quoteSnapshot = { ...quoteSnapshot, product_name: quote.productName, variant_title: quote.variantTitle, sku: quote.sku, unit_price: quote.unitPrice, subtotal: quote.subtotal, delivery_charge: quote.deliveryCharge, grand_total: quote.grandTotal, delivery_zone: quote.deliveryZone }
    } catch {
      // A partial draft remains recoverable even while the quote is incomplete.
    }
  }
  const result = await markCheckoutSession({ checkoutRequestId: value.checkoutRequestId, source: 'QUICK_ORDER', status: value.stage, customerPhone: value.phone || null, customerEmail: value.email || null, quoteSnapshot })
  return { ok: result.ok }
}

export async function createGuestCodOrder(input: unknown): Promise<ActionResult<OrderSuccessSummary>> {
  const parsed = guestOrderInputSchema.safeParse(input)
  if (!parsed.success) return { ok: false, message: 'Please correct the highlighted details.', fieldErrors: fieldErrors(parsed.error) }

  const division = parsed.data.division?.trim() ?? ''
  const inferredLocation = resolveDeliveryFieldsFromAddress(division, parsed.data.address)
  const payload: GuestOrderInput = {
    ...parsed.data,
    division,
    phone: normalizePhone(parsed.data.phone),
    email: parsed.data.email || '',
    district: parsed.data.district?.trim() || inferredLocation.district,
    area: parsed.data.area?.trim() || inferredLocation.area,
  }
  try {
    // This preflight makes unavailable-state feedback clearer; the database function performs the final locked revalidation.
    const quote = await loadVariantQuote(payload, payload.division, payload.address)
    if (!quote.available) return { ok: false, message: 'The selected quantity is no longer available. Please adjust your order and try again.' }

    const risk = await assessCustomerRisk({ phone: payload.phone })
    if (risk.action === 'MANUAL_REVIEW' || risk.action === 'BLOCK' || risk.action === 'REQUIRE_PREPAYMENT' || risk.action === 'TEMPORARILY_RESTRICT') return { ok: false, message: 'We need to verify a few details before accepting this Cash on Delivery order. Please contact support for help.' }

    const admin = createAdminClient()
    const { data, error } = await admin.rpc('create_guest_cod_order', {
      p_product_id: payload.productId,
      p_variant_id: payload.variantId,
      p_quantity: payload.quantity,
      p_checkout_request_id: payload.checkoutRequestId,
      p_customer_name: payload.fullName,
      p_customer_phone: payload.phone,
      p_customer_email: payload.email || null,
      p_division: payload.division || null,
      p_district: payload.district,
      p_area: payload.area,
      p_address: payload.address,
      p_postal_code: payload.postalCode || null,
      p_notes: payload.notes || null,
    })

    if (error || !Array.isArray(data) || !data[0]?.order_id) {
      const message = error?.message ?? 'Unable to create your order.'
      if (message.includes('INSUFFICIENT_STOCK')) return { ok: false, message: 'The selected quantity is no longer available. Please adjust your order and try again.' }
      if (message.includes('PRODUCT_UNAVAILABLE')) return { ok: false, message: 'This product is not currently available to order.' }
      if (message.includes('INVALID_QUANTITY')) return { ok: false, message: 'Please choose a valid quantity.' }
      return { ok: false, message: 'We could not place your order right now. No payment has been collected. Please try again.' }
    }

    const summary = await loadOrderSuccessById(String(data[0].order_id))
    after(async () => {
      const results = await Promise.allSettled([
        markCheckoutSession({ checkoutRequestId: payload.checkoutRequestId, source: 'QUICK_ORDER', status: 'COMPLETED', customerPhone: payload.phone, customerEmail: payload.email || null, completedOrderId: summary.orderId }),
        recordCommerceEvent({ eventId: `${payload.checkoutRequestId}:completed`, eventName: 'ORDER_COMPLETED', sessionId: payload.checkoutRequestId, orderId: summary.orderId, metadata: { source: 'QUICK_ORDER', order_number: summary.orderNumber } }),
        recordPurchaseOnce({ orderId: summary.orderId, orderNumber: summary.orderNumber, value: summary.grandTotal, sessionId: payload.checkoutRequestId, consent: { analytics: payload.analyticsConsent, marketing: payload.marketingConsent }, items: summary.items.map((item) => ({ item_id: item.sku, item_name: item.productName, price: item.unitPrice, quantity: item.quantity })) }),
        queueOrderConfirmationEmails(summary),
      ])
      const purchaseResult = results[2]
      if (purchaseResult.status === 'rejected') console.error('[analytics] purchase dispatch failed', purchaseResult.reason instanceof Error ? purchaseResult.reason.message : String(purchaseResult.reason))
      else { const value = purchaseResult.value as { ok: boolean; duplicate: boolean; skipped?: boolean; deliveries?: unknown }; console.log(JSON.stringify({ level: 'info', msg: 'purchase_analytics_result', orderId: summary.orderId, ok: value.ok, skipped: value.skipped, duplicate: value.duplicate, deliveries: value.deliveries })) }
    })
    return { ok: true, data: summary }
  } catch (error) {
    return { ok: false, message: error instanceof Error && error.message.includes('available') ? error.message : 'We could not place your order right now. No payment has been collected. Please try again.' }
  }
}

type AdvancePaymentResult = { paymentRequired: true; orderId: string; orderNumber: string; paymentId: string; redirectUrl: string }

export async function createGuestOrderWithRisk(input: unknown): Promise<ActionResult<OrderSuccessSummary | AdvancePaymentResult>> {
  const parsed = guestOrderInputSchema.safeParse(input)
  if (!parsed.success) return { ok: false, message: 'Please correct the highlighted details.', fieldErrors: fieldErrors(parsed.error) }
  const division = parsed.data.division?.trim() ?? ''
  const inferredLocation = resolveDeliveryFieldsFromAddress(division, parsed.data.address)
  const payload: GuestOrderInput = {
    ...parsed.data,
    division,
    phone: normalizePhone(parsed.data.phone),
    email: parsed.data.email || '',
    district: parsed.data.district?.trim() || inferredLocation.district,
    area: parsed.data.area?.trim() || inferredLocation.area,
  }

  try {
    // Run the two independent preflight checks together; the database RPC remains the final authoritative check.
    const [quote, risk] = await Promise.all([
      loadVariantQuote(payload, payload.division, payload.address),
      assessCustomerRisk({ phone: payload.phone }),
    ])
    if (!quote.available) return { ok: false, message: 'The selected quantity is no longer available. Please adjust your order and try again.' }
    if (payload.expectedGrandTotal !== undefined && payload.expectedGrandTotal !== quote.grandTotal) {
      return { ok: false, message: 'মোট মূল্য পরিবর্তিত হয়েছে। নতুন মূল্য দেখে আবার অর্ডার কনফার্ম করুন।', quote }
    }
    const paymentRequirement = paymentRequirementForRiskAction(risk.action)
    if (paymentRequirement === 'COD') {
      const db = createAdminClient()
      const { data, error } = await db.rpc('create_guest_cod_order', {
        p_product_id: payload.productId,
        p_variant_id: payload.variantId,
        p_quantity: payload.quantity,
        p_checkout_request_id: payload.checkoutRequestId,
        p_customer_name: payload.fullName,
        p_customer_phone: payload.phone,
        p_customer_email: payload.email || null,
        p_division: payload.division || null,
        p_district: payload.district,
        p_area: payload.area,
        p_address: payload.address,
        p_postal_code: payload.postalCode || null,
        p_notes: payload.notes || null,
      })
      if (error || !Array.isArray(data) || !data[0]?.order_id) {
        const message = error?.message ?? 'Unable to create your order.'
        if (message.includes('INSUFFICIENT_STOCK')) return { ok: false, message: 'The selected quantity is no longer available. Please adjust your order and try again.' }
        if (message.includes('PRODUCT_UNAVAILABLE')) return { ok: false, message: 'This product is not currently available to order.' }
        if (message.includes('INVALID_QUANTITY')) return { ok: false, message: 'Please choose a valid quantity.' }
        return { ok: false, message: 'We could not place your order right now. No payment has been collected. Please try again.' }
      }
      const summary = await loadOrderSuccessById(String(data[0].order_id))
      after(async () => {
        await Promise.allSettled([
          markCheckoutSession({ checkoutRequestId: payload.checkoutRequestId, source: payload.checkoutSource, status: 'COMPLETED', customerPhone: payload.phone, customerEmail: payload.email || null, completedOrderId: summary.orderId }),
          recordCommerceEvent({ eventId: `${payload.checkoutRequestId}:completed`, eventName: 'ORDER_COMPLETED', sessionId: payload.checkoutRequestId, orderId: summary.orderId, metadata: { source: payload.checkoutSource, order_number: summary.orderNumber } }),
          recordPurchaseOnce({ orderId: summary.orderId, orderNumber: summary.orderNumber, value: summary.grandTotal, sessionId: payload.checkoutRequestId, consent: { analytics: payload.analyticsConsent, marketing: payload.marketingConsent }, items: summary.items.map((item) => ({ item_id: item.sku, item_name: item.productName, price: item.unitPrice, quantity: item.quantity })) }),
          queueOrderConfirmationEmails(summary),
        ])
      })
      return { ok: true, data: summary }
    }
    if (paymentRequirement === 'MANUAL_REVIEW') return { ok: false, message: 'We need to verify a few details before accepting this order. Please contact support for help.' }
    const provider = await paymentProviderForPaymentRequirement(paymentRequirement)
    verifyPaymentProvider(provider)
    const db = createAdminClient()
    const { data, error } = await db.rpc('create_guest_advance_order', {
      p_product_id: payload.productId,
      p_variant_id: payload.variantId,
      p_quantity: payload.quantity,
      p_checkout_request_id: payload.checkoutRequestId,
      p_customer_name: payload.fullName,
      p_customer_phone: payload.phone,
      p_customer_email: payload.email || null,
      p_division: payload.division || null,
      p_district: payload.district,
      p_area: payload.area,
      p_address: payload.address,
      p_postal_code: payload.postalCode || null,
      p_notes: payload.notes || null,
    })
    if (error || !Array.isArray(data) || !data[0]?.order_id) return { ok: false, message: 'We could not prepare your secure payment checkout. No payment was collected. Please try again.' }
    const row = data[0] as { order_id: string; order_number: string; created_new: boolean }

    if (!row.created_new) {
      const existingPayments = await getPaymentsForOrder(row.order_id)
      const existing = existingPayments.find((payment) => payment.paymentUrl)
      if (existing?.paymentUrl) return { ok: true, data: { paymentRequired: true, orderId: row.order_id, orderNumber: row.order_number, paymentId: existing.id, redirectUrl: existing.paymentUrl } }
      return { ok: false, message: 'This checkout request has already been submitted. Please use your existing payment link or contact support.' }
    }

    const siteUrl = process.env.NEXT_PUBLIC_SITE_URL || 'https://www.sahigadget.shop'
    let payment
    try {
      payment = await initiatePaymentForOrder({ orderId: row.order_id, amount: quote.grandTotal, paymentRequirement, idempotencyKey: `checkout:${row.order_id}:${payload.checkoutRequestId}`, customerName: payload.fullName, customerEmail: payload.email || null, customerPhone: payload.phone, successUrl: `${siteUrl}/payment/status?orderId=${row.order_id}&checkoutRequestId=${payload.checkoutRequestId}`, failUrl: `${siteUrl}/payment/status?orderId=${row.order_id}&checkoutRequestId=${payload.checkoutRequestId}&state=failed`, cancelUrl: `${siteUrl}/payment/status?orderId=${row.order_id}&checkoutRequestId=${payload.checkoutRequestId}&state=cancelled` })
    } catch (error) {
      if (error instanceof PaymentError) return { ok: false, message: 'Secure online payment is temporarily unavailable. No payment was collected. Please try again or contact support.' }
      return { ok: false, message: 'Secure online payment could not be started. No payment was collected. Please try again.' }
    }
    if (!payment.paymentUrl) return { ok: false, message: 'Secure online payment could not be started. No payment was collected. Please try again.' }
    await markCheckoutSession({ checkoutRequestId: payload.checkoutRequestId, source: payload.checkoutSource, status: 'PAYMENT_INITIATED', customerPhone: payload.phone, customerEmail: payload.email || null, completedOrderId: null })
    await recordCommerceEvent({ eventId: `${payload.checkoutRequestId}:payment-initiated`, eventName: 'PAYMENT_INITIATED', sessionId: payload.checkoutRequestId, orderId: row.order_id, metadata: { source: payload.checkoutSource, provider: 'BDGATE' } })
    return { ok: true, data: { paymentRequired: true, orderId: row.order_id, orderNumber: row.order_number, paymentId: payment.id, redirectUrl: payment.paymentUrl } }
  } catch (error) {
    return { ok: false, message: error instanceof Error && error.message.includes('available') ? error.message : 'We could not prepare your order securely. No payment was collected. Please try again.' }
  }
}

export async function lookupGuestOrder(input: unknown): Promise<ActionResult<TrackingSummary>> {
  const parsed = trackingLookupSchema.safeParse(input)
  if (!parsed.success) return { ok: false, message: 'Please correct the highlighted details.', fieldErrors: fieldErrors(parsed.error) }
  const admin = createAdminClient()
  const { data: order, error } = await admin
    .from('orders')
    .select('id,order_number,order_status,created_at,payment_method,payment_status,subtotal,discount_total,delivery_charge,grand_total')
    .eq('order_number', parsed.data.orderNumber.toUpperCase())
    .eq('customer_phone_snapshot', normalizePhone(parsed.data.phone))
    .maybeSingle()
  if (error || !order) return { ok: false, message: 'We could not find a matching order. Check the order number and mobile number, then try again.' }

  const orderId = (order as { id: string }).id
  const [{ data: items, error: itemsError }, { data: history, error: historyError }] = await Promise.all([
    admin.from('order_items').select('product_name_snapshot,variant_title_snapshot,quantity,warranty_policy_snapshot').eq('order_id', orderId).order('created_at'),
    admin.from('order_status_history').select('new_status,created_at').eq('order_id', orderId).order('created_at'),
  ])
  if (itemsError || historyError) return { ok: false, message: 'We found the order but could not load its status safely. Please try again.' }

  const safeOrder = order as unknown as Record<string, unknown>
  const safeItems = (items ?? []) as Array<Record<string, unknown>>
  const safeHistory = (history ?? []) as Array<Record<string, unknown>>
  return {
    ok: true,
    data: {
      orderNumber: String(safeOrder.order_number),
      status: String(safeOrder.order_status),
      createdAt: String(safeOrder.created_at),
      paymentMethod: 'COD',
      paymentStatus: String(safeOrder.payment_status),
      subtotal: Number(safeOrder.subtotal),
      discountTotal: Number(safeOrder.discount_total),
      deliveryCharge: Number(safeOrder.delivery_charge),
      grandTotal: Number(safeOrder.grand_total),
      warrantyPolicy: safeItems.map((item) => item.warranty_policy_snapshot ? String(item.warranty_policy_snapshot) : '').find(Boolean) ?? null,
      canDownloadInvoice: true,
      timeline: safeHistory.map((item) => ({ status: String(item.new_status), createdAt: String(item.created_at) })),
      items: safeItems.map((item) => ({
        productName: String(item.product_name_snapshot),
        variantTitle: String(item.variant_title_snapshot),
        quantity: Number(item.quantity),
      })),
    },
  }
}
