// Three ticked rows with their bar, for the lists of cases and of internal tickets.
const bar = (page) => page.getByRole('region', { name: 'Selection actions' });
exports.tickThree = async (page) => {
  for (const index of [0, 1, 2]) await page.getByRole('checkbox', { name: 'Select row' }).nth(index).click();
  await page.getByText('3 selected').last().waitFor();
};
exports.tickedMarks = (page) => [page.getByRole('checkbox', { name: 'Select row' }).first(), bar(page)];
