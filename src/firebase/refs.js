import { ref, child } from "firebase/database";
import { db } from "./config";
import * as N from "./nodes";


export const root = () => rootRestoran();

// ROOT
export const rootRestoran = () =>
  ref(db, N.ROOT_RESTORAN);

// Application settings live under the existing restaurant root.
export const currencySettingRef = () =>
  child(child(rootRestoran(), N.APP_SETTINGS), N.CURRENCY);

export const kitchenOrdersTogetherSettingRef = () =>
  child(child(rootRestoran(), N.APP_SETTINGS), N.KITCHEN_ORDERS_TOGETHER);

export const fiskalSettingsRef = () =>
  child(child(rootRestoran(), N.APP_SETTINGS), N.FISKALIZACIJA);

export const stornoRequestSettingsRef = () =>
  child(child(rootRestoran(), N.APP_SETTINGS), "StornoRequests");

export const receiptClosingSettingRef = () =>
  child(fiskalSettingsRef(), "allowReceiptClosing");

export const voiceUsageRef = () =>
  child(rootRestoran(), N.VOICE_USAGE);

// MENU
export const menuRestoran = () =>
  child(rootRestoran(), N.MENU_RESTORAN);

export const menuByDate = (date) =>
  child(menuRestoran(), date);

export const menuDataByDate = (date) =>
  child(menuByDate(date), N.MENU_PODACI);

export const menuData = () =>
  child(menuRestoran(), N.MENU_PODACI);

export const menuDrinkItems = () =>
  child(menuRestoran(), N.MENU_PODACI_PICE);

export const menuFirmeItems = () =>
  child(menuRestoran(), N.MENU_PODACI_FIRME);

export const menuItemRef = (menuNode, menuItemId) => {
  const safeNode =
    menuNode === N.MENU_PODACI_PICE
      ? N.MENU_PODACI_PICE
      : menuNode === N.MENU_PODACI_FIRME
        ? N.MENU_PODACI_FIRME
        : N.MENU_PODACI;
  return child(child(menuRestoran(), safeNode), String(menuItemId));
};

export const menuShowFood = () =>
  child(menuRestoran(), N.MENU_SHOW_FOOD);

export const menuShowDrinks = () =>
  child(menuRestoran(), N.MENU_SHOW_DRINKS);

export const menuDrinkItem = (menuItemId) =>
  child(menuDrinkItems(), String(menuItemId));

export const menuDrinkStock = (menuItemId) =>
  child(menuDrinkItem(menuItemId), N.MENU_STANJE);

export const menuDrinkStockPath = (menuItemId) =>
  `${N.MENU_RESTORAN}/${N.MENU_PODACI_PICE}/${menuItemId}/${N.MENU_STANJE}`;

export const menuCreateAt = () =>
  child(menuRestoran(), N.MENU_CREATE_AT);

export const menuCreateAtMillis = () =>
  child(menuRestoran(), N.MENU_CREATE_AT_MILLIS);

// INFO
export const infoConnected = () =>
  ref(db, N.INFO_CONNECTED);

export const expire = () =>
  child(rootRestoran(), N.EXPIRE);

export const notificationRef = () =>
  child(rootRestoran(), N.NOTIFIKACIJA);

// USERS
export const usersRestoran = () =>
  child(rootRestoran(), N.USERS_RESTORAN);

// Articles and beverage accounting (same Firebase nodes as Android ArtikliActivity)
export const artikliRestoran = () =>
  child(rootRestoran(), N.ARTIKLI);

export const formaRestoran = () =>
  child(rootRestoran(), N.FORMA);

// Statistics (same paths as the Android FirebaseRefs)
export const statisticsRestoran = () =>
  child(rootRestoran(), N.STATISTICS);

export const konobariRestoran = () =>
  child(statisticsRestoran(), N.KONOBARI);

export const waiterStatistics = (userId) =>
  child(konobariRestoran(), userId);

export const waiterStatisticPath = (userId, dateKey, field) =>
  `${N.ROOT_RESTORAN}/${N.STATISTICS}/${N.KONOBARI}/${userId}/${dateKey}/${field}`;

export const waiterMonthStatistics = (userId, year, month) =>
  child(child(waiterStatistics(userId), year), month);

// ORDERS
export const ordersRestoran = () =>
  child(rootRestoran(), N.ORDERS_RESTORAN);

export const orderRef = (orderId) =>
  child(ordersRestoran(), orderId);

export const orderFoodPreparation = (orderId) =>
  child(orderRef(orderId), N.ORDER_PREPARATION_FOOD);

export const orderDrinkPreparation = (orderId) =>
  child(orderRef(orderId), N.ORDER_PREPARATION_DRINKS);

// COMPLETE
export const completeOrdersRestoran = () =>
  child(rootRestoran(), N.COMPLETE_ORDERS_RESTORAN);

export const completeOrderRef = (userId, orderId) =>
  child(child(completeOrdersRestoran(), userId), orderId);

export const completeOrderFieldPath = (userId, orderId, field) =>
  `${N.COMPLETE_ORDERS_RESTORAN}/${userId}/${orderId}/${field}`;

// Deleted orders (archived without affecting totals or notifications)
export const deletedOrdersRestoran = () =>
  child(rootRestoran(), N.DELETED_ORDERS_NODE);

export const deletedOrderRef = (userId, orderId) =>
  child(child(deletedOrdersRestoran(), userId), orderId);

// Relative path for an atomic multi-location update rooted at rootRestoran().
export const deletedOrderPath = (userId, orderId) =>
  `${N.DELETED_ORDERS_NODE}/${userId}/${orderId}`;

// TOTAL PRICE
export const totalPriceRestoran = () =>
  child(rootRestoran(), N.TOTAL_PRICE_RESTORAN);

export const totalRestoranRef = () =>
  child(totalPriceRestoran(), N.TOTAL_RESTORAN);

export const totalPrvaRef = () =>
  child(totalPriceRestoran(), N.TOTAL_PRVA);

export const totalDrugaRef = () =>
  child(totalPriceRestoran(), N.TOTAL_DRUGA);

// GLOBAL LOCK
export const globalLockRef = () =>
  child(totalPriceRestoran(), N.GLOBAL_LOCK);
export const globalLockPath = () =>
  `${N.ROOT_RESTORAN}/${N.TOTAL_PRICE_RESTORAN}/${N.GLOBAL_LOCK}`;

// TRANSACTION LOCKS
export const transactionLocksRestoran = () =>
  child(rootRestoran(), N.TRANSACTION_LOCKS_RESTORAN);

export const transactionLocks = () =>
  child(rootRestoran(), N.TRANSACTION_LOCKS);

export const transactionLockRef = (orderId) =>
  child(transactionLocksRestoran(), orderId);

// RESET
export const totalResetRef = () =>
  child(totalPriceRestoran(), N.RESET);

// MJESECI
export const mjeseciRestoran = () =>
  child(statisticsRestoran(), N.MJESECI_RESTORAN);

// APP UPDATE
export const appUpdateRestoran = () =>
  child(rootRestoran(), N.APP_UPDATE_RESTORAN);

// SMJENA
export const smjenaRef = () =>
  child(rootRestoran(), N.SMJENA);
export const smjenaPath = () =>
  `${N.ROOT_RESTORAN}/${N.SMJENA}`;

// OBRACUN
export const obracunRestoran = () =>
  child(rootRestoran(), N.OBRACUN);
export const obracunDnevni = (datumKey) =>
  child(obracunRestoran(), String(datumKey));
  
