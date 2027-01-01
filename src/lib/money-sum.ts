/**
 * Adds amounts without the tail JavaScript leaves (1000.1 + 0.21 is 1000.3100000000001). Six places, not
 * two: an amount split over several people or channels keeps its parts until the screen rounds them.
 */
export const addMoney = (sum: number, amount: number): number => Math.round((sum + amount) * 1e6) / 1e6;
