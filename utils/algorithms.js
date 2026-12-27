/**
 * Classic DSA algorithms used by Aawash listing discovery:
 *  1. Merge Sort — stable O(n log n) sorting for room listings.
 *  2. Binary Search (lowerBound / upperBound) — O(log n) price-range filtering on sorted rooms.
 */

function compareBy(a, b, key, order = "asc") {
  let valA;
  let valB;

  if (key === "createdAt") {
    valA = a.createdAt ? new Date(a.createdAt).getTime() : 0;
    valB = b.createdAt ? new Date(b.createdAt).getTime() : 0;
  } else {
    valA = Number(a[key]) || 0;
    valB = Number(b[key]) || 0;
  }

  return order === "desc" ? valB - valA : valA - valB;
}

/**
 * Merges two already-sorted halves stably.
 */
function merge(left, right, key, order) {
  const result = [];
  let i = 0;
  let j = 0;

  while (i < left.length && j < right.length) {
    // <= preserves original relative order (stability)
    if (compareBy(left[i], right[j], key, order) <= 0) {
      result.push(left[i]);
      i += 1;
    } else {
      result.push(right[j]);
      j += 1;
    }
  }

  while (i < left.length) {
    result.push(left[i]);
    i += 1;
  }
  while (j < right.length) {
    result.push(right[j]);
    j += 1;
  }

  return result;
}

/**
 * Stable Merge Sort — Time: O(n log n), Space: O(n).
 * @param {Array<object>} rooms
 * @param {"price"|"bedrooms"|"createdAt"} key
 * @param {"asc"|"desc"} order
 * @returns {Array<object>} New sorted array
 */
function mergeSortRooms(rooms, key = "price", order = "asc") {
  if (!Array.isArray(rooms) || rooms.length <= 1) {
    return Array.isArray(rooms) ? rooms.slice() : [];
  }

  const mid = Math.floor(rooms.length / 2);
  const left = mergeSortRooms(rooms.slice(0, mid), key, order);
  const right = mergeSortRooms(rooms.slice(mid), key, order);

  return merge(left, right, key, order);
}

/**
 * Finds the first index where room.price >= target in a price-ascending array.
 * Time: O(log n), Space: O(1).
 */
function lowerBoundPrice(sortedRooms, target) {
  let low = 0;
  let high = sortedRooms.length;

  while (low < high) {
    const mid = low + Math.floor((high - low) / 2);
    const price = Number(sortedRooms[mid].price) || 0;
    if (price < target) {
      low = mid + 1;
    } else {
      high = mid;
    }
  }

  return low;
}

/**
 * Finds the first index where room.price > target in a price-ascending array.
 * Time: O(log n), Space: O(1).
 */
function upperBoundPrice(sortedRooms, target) {
  let low = 0;
  let high = sortedRooms.length;

  while (low < high) {
    const mid = low + Math.floor((high - low) / 2);
    const price = Number(sortedRooms[mid].price) || 0;
    if (price <= target) {
      low = mid + 1;
    } else {
      high = mid;
    }
  }

  return low;
}

/**
 * Filters a price-ascending array to [minPrice, maxPrice] using Binary Search.
 * Time: O(log n) to locate bounds + O(k) to slice k matching rooms.
 */
function binarySearchByPriceRange(sortedRooms, minPrice, maxPrice) {
  if (!Array.isArray(sortedRooms) || sortedRooms.length === 0) return [];

  const hasMin = minPrice !== undefined && minPrice !== null && minPrice !== "";
  const hasMax = maxPrice !== undefined && maxPrice !== null && maxPrice !== "";

  const start = hasMin ? lowerBoundPrice(sortedRooms, Number(minPrice)) : 0;
  const end = hasMax ? upperBoundPrice(sortedRooms, Number(maxPrice)) : sortedRooms.length;

  if (start >= end) return [];
  return sortedRooms.slice(start, end);
}

module.exports = {
  mergeSortRooms,
  lowerBoundPrice,
  upperBoundPrice,
  binarySearchByPriceRange,
};
