
export interface SubCategory {
  key: string;
  label: string;
  hint: string;
}

export interface CategoryGroup {
  icon: string;
  subs: SubCategory[];
}


export const PRODUCT_CATEGORIES = {
  Food: {
    icon: '🍲',
    subs: [
      { key: 'rice-dishes',        label: 'Rice dishes',        hint: 'Jollof, fried rice, waakye, assorted rice' },
      { key: 'local-dishes',       label: 'Local dishes',       hint: 'Banku, fufu, kenkey, tuo zaafi, omo tuo' },
      { key: 'soups-and-stews',    label: 'Soups & stews',      hint: 'Light soup, groundnut soup, palm nut soup, kontomire' },
      { key: 'fast-food',          label: 'Fast food',          hint: 'Burgers, pizza, shawarma, fries' },
      { key: 'chicken-and-grills', label: 'Chicken & grills',   hint: 'Fried or grilled chicken, kebab, suya' },
      { key: 'breakfast',          label: 'Breakfast',          hint: 'Koko, oats, bread and egg, tea bread' },
      { key: 'noodles-and-pasta',  label: 'Noodles & pasta',    hint: 'Indomie, spaghetti, macaroni' },
      { key: 'seafood',            label: 'Seafood',            hint: 'Fish, tilapia, crab, prawns' },
      { key: 'pastries-and-bakery',label: 'Pastries & bakery',  hint: 'Cakes, doughnuts, bread, pies' },
      { key: 'snacks',             label: 'Snacks',             hint: 'Meat pie, spring rolls, chin chin, plantain chips' },
      { key: 'desserts-and-ice-cream', label: 'Desserts & ice cream', hint: 'Ice cream, puddings, sweet treats' },
      { key: 'salads-and-healthy', label: 'Salads & healthy',   hint: 'Salads, wraps, fruit bowls' },
      { key: 'party-and-catering', label: 'Party packs & catering', hint: 'Trays, buffet, bulk orders' },
    ],
  },
  Drinks: {
    icon: '🥤',
    subs: [
      { key: 'soft-drinks',        label: 'Soft drinks',        hint: 'Coke, Fanta, Sprite, Pepsi' },
      { key: 'water',              label: 'Water',              hint: 'Sachet, bottled, dispenser refills' },
      { key: 'juices-and-smoothies', label: 'Juices & smoothies', hint: 'Fresh juice, packaged juice, smoothies' },
      { key: 'local-drinks',       label: 'Local drinks',       hint: 'Sobolo, asaana, brukina, lamugin, palm wine' },
      { key: 'hot-drinks',         label: 'Hot drinks',         hint: 'Tea, coffee, hot chocolate' },
      { key: 'malt-and-energy-drinks', label: 'Malt & energy drinks', hint: 'Malta, Red Bull, Storm' },
      { key: 'beer',               label: 'Beer',               hint: 'Star, Club, Guinness, imported beer' },
      { key: 'wine-and-spirits',   label: 'Wine & spirits',     hint: 'Wine, whisky, gin, liqueurs' },
    ],
  },
  Grocery: {
    icon: '🛒',
    subs: [
      { key: 'fresh-produce',      label: 'Fresh produce',      hint: 'Fruits, vegetables, tubers, plantain' },
      { key: 'meat-and-fish',      label: 'Meat & fish',        hint: 'Fresh and frozen meat, chicken, fish' },
      { key: 'eggs-and-dairy',     label: 'Eggs & dairy',       hint: 'Eggs, milk, yoghurt, cheese' },
      { key: 'grains-and-staples', label: 'Grains & staples',   hint: 'Rice, gari, maize, beans, flour, pasta' },
      { key: 'oil-and-spices',     label: 'Cooking oil & spices', hint: 'Oil, tomato paste, seasoning, salt' },
      { key: 'canned-and-packaged',label: 'Canned & packaged',  hint: 'Tinned fish, tomatoes, beans, sauces' },
      { key: 'bread-and-spreads',  label: 'Bread & spreads',    hint: 'Bread, butter, jam, cereal, milo' },
      { key: 'snacks-and-sweets',  label: 'Snacks & sweets',    hint: 'Biscuits, chocolate, sweets, crisps' },
      { key: 'frozen-foods',       label: 'Frozen foods',       hint: 'Frozen chicken, fish, vegetables' },
      { key: 'household-and-cleaning', label: 'Household & cleaning', hint: 'Detergent, soap, tissue, bleach' },
      { key: 'baby-and-kids',      label: 'Baby & kids',        hint: 'Baby food, diapers, wipes' },
    ],
  },
  Pharmacy: {
    icon: '💊',
    subs: [
      { key: 'pain-relief',        label: 'Pain relief',        hint: 'Paracetamol, ibuprofen, muscle rubs' },
      { key: 'cold-and-flu',       label: 'Cold & flu',         hint: 'Cough syrup, lozenges, decongestants' },
      { key: 'vitamins-and-supplements', label: 'Vitamins & supplements', hint: 'Vitamin C, multivitamins, tonics' },
      { key: 'first-aid',          label: 'First aid',          hint: 'Plasters, bandages, antiseptic' },
      { key: 'digestive-health',   label: 'Digestive health',   hint: 'Antacids, ORS, laxatives' },
      { key: 'skin-care',          label: 'Skin care',          hint: 'Creams, lotions, sunscreen' },
      { key: 'personal-care',      label: 'Personal care',      hint: 'Oral care, deodorant, sanitary pads' },
      { key: 'baby-and-mother',    label: 'Baby & mother',      hint: 'Baby care, maternity, feeding' },
      { key: 'family-planning',    label: 'Family planning & sexual health', hint: 'Contraceptives, test kits' },
      { key: 'herbal-and-traditional', label: 'Herbal & traditional', hint: 'Herbal remedies and tonics' },
      { key: 'medical-devices',    label: 'Medical devices',    hint: 'BP monitors, thermometers, glucometers' },
    ],
  },
  Boutique: {
    icon: '👗',
    subs: [
      { key: 'mens-clothing',      label: "Men's clothing",     hint: 'Shirts, trousers, suits, T-shirts' },
      { key: 'womens-clothing',    label: "Women's clothing",   hint: 'Dresses, tops, skirts, jeans' },
      { key: 'kids-clothing',      label: "Kids' clothing",     hint: 'Children and baby wear' },
      { key: 'traditional-wear',   label: 'Traditional wear',   hint: 'Kente, kaftan, smock, African print' },
      { key: 'shoes',              label: 'Shoes',              hint: 'Sneakers, sandals, heels, slippers' },
      { key: 'bags-and-luggage',   label: 'Bags & luggage',     hint: 'Handbags, backpacks, suitcases' },
      { key: 'jewellery-and-accessories', label: 'Jewellery & accessories', hint: 'Watches, necklaces, belts, caps' },
      { key: 'beauty-and-cosmetics', label: 'Beauty & cosmetics', hint: 'Makeup, nail care, skin products' },
      { key: 'hair-and-wigs',      label: 'Hair & wigs',        hint: 'Wigs, weaves, extensions, hair care' },
      { key: 'perfumes',           label: 'Perfumes',           hint: 'Fragrances and body sprays' },
      { key: 'underwear-and-sleepwear', label: 'Underwear & sleepwear', hint: 'Innerwear, pyjamas' },
    ],
  },
  Electronics: {
    icon: '📱',
    subs: [
      { key: 'phones-and-tablets', label: 'Phones & tablets',   hint: 'Smartphones, feature phones, tablets' },
      { key: 'phone-accessories',  label: 'Phone accessories',  hint: 'Cases, screen guards, cables' },
      { key: 'laptops-and-computers', label: 'Laptops & computers', hint: 'Laptops, desktops, monitors' },
      { key: 'computer-accessories', label: 'Computer accessories', hint: 'Mouse, keyboard, flash drives, printers' },
      { key: 'audio',              label: 'Audio',              hint: 'Earbuds, headphones, speakers' },
      { key: 'tvs-and-home-theatre', label: 'TVs & home theatre', hint: 'TVs, decoders, sound bars' },
      { key: 'kitchen-appliances', label: 'Kitchen appliances', hint: 'Blenders, kettles, microwaves, gas cookers' },
      { key: 'home-appliances',    label: 'Home appliances',    hint: 'Fans, irons, fridges, washing machines' },
      { key: 'power-and-lighting', label: 'Power & lighting',   hint: 'Power banks, chargers, bulbs, extensions' },
      { key: 'smart-watches',      label: 'Smart watches',      hint: 'Smart watches and fitness bands' },
      { key: 'gaming',             label: 'Gaming',             hint: 'Consoles, controllers, games' },
      { key: 'cameras-and-security', label: 'Cameras & security', hint: 'CCTV, cameras, doorbells' },
    ],
  },
  Other: {
    icon: '📦',
    subs: [
      { key: 'gifts-and-flowers',  label: 'Gifts & flowers',    hint: 'Bouquets, gift sets, cards' },
      { key: 'stationery-and-books', label: 'Stationery & books', hint: 'Books, pens, school supplies' },
      { key: 'home-and-kitchenware', label: 'Home & kitchenware', hint: 'Pots, plates, bedding, decor' },
      { key: 'toys-and-games',     label: 'Toys & games',       hint: 'Toys, board games, puzzles' },
      { key: 'sports-and-fitness', label: 'Sports & fitness',   hint: 'Gym gear, balls, jerseys' },
      { key: 'tools-and-hardware', label: 'Tools & hardware',   hint: 'Hand tools, paint, plumbing' },
      { key: 'other',              label: 'Anything else',      hint: "Doesn't fit the above" },
    ],
  },
};
export const categoriesPayload = () =>
  Object.entries(PRODUCT_CATEGORIES).map(([name, c]) => ({ name, icon: c.icon, subs: c.subs }));

/** Returns the key if valid for that parent, null if empty, throws otherwise. */
export function validateSubCategory(category: string, sub?: string | null) {
  const key = sub?.trim().toLowerCase();
  if (!key) return null;
  const group = (PRODUCT_CATEGORIES as any)[category];
  if (!group || !group.subs.some((s: any) => s.key === key)) {
    throw new Error(`"${key}" is not a valid sub-category for ${category}`);
  }
  return key;
}