---
title: The Applications page
summary: Keep track of each student's application for a programme, from the first form to the fee.
for: Everyone whose role includes applications
order: 130
screens: /dashboard/applications
keywords: custom columns, apply, application number, admission form, intake, program, university, applicant, start application, filter applications, documents to review, my applications, application owner, import applications
related: sales/application-page, sales/application-fields, sales/import-applications, sales/application-documents, sales/application-numbering
module: Product catalog
---
An application is one student applying for one program. It has its own number, documents and stages. Use it when Demo Student 12 decides to apply for B.Tech CSE.

1. Open **Applications** in the menu, under **Sales**.
   ![The list of applications](sales-applications)
2. Find one by application number, applicant or program in the search box.
3. Press a row to open [the application](sales/application-page).

## See the ones you need

Above the list you choose what it shows:

| Choice | What you see |
|---|---|
| **Open** | Applications that are not won or closed |
| **Documents needed** | Open ones where a required document is missing, rejected or expired |
| **Documents to review** | Open ones where somebody uploaded a document that nobody checked yet |
| **Documents complete** | Open ones with nothing left to verify |
| **Closed** | Won and closed ones |

Next to that you can choose a stage, a program and an owner. **Mine** shows your own. A stage shows the applications of every program that has a stage with that name.

If you have [your own fields](sales/application-fields) on applications, press **Filters** to filter by them. The button with the columns shows them in the list.

The column **Documents** says how many required documents are left. **Export** makes a file of what the filters show.

To keep an eye on them, add a tab to one of your [Views](sales/views) that shows applications, for example with **Open or closed** is **Open** and **Documents to review** is more than 0. The tab then shows the count.

## Create an application

1. Press **Create application**. On a lead or an opportunity, press **Add** and then **Application**.
   ![The Create application window](sales-application-new)
2. Choose the **Applicant** and the **Program**.
3. Choose the **Initial stage**, which is where the application starts.
4. Choose the **Course** and the **Intake**, if you know them.
5. Under **Linked opportunity**, choose the student's opportunity, if there is one.
6. Fill in your own fields, if the window shows some.
7. Press **Create application**.

The CRM gives the number by itself. The owner of the lead usually becomes the owner of the application too.

Students can also apply by themselves on a [portal](service/portals). Their application appears here when they start it.

Admins can [import applications from a file](sales/import-applications), with their old numbers and dates.

## Change many applications at once

1. Tick the applications in the list. To take all that match your filters, tick one and press **Select all** in the bar at the bottom.
2. Press **Change stage** or **Change owner**.
   ![The Change stage window for three applications](sales-applications-bulk)
3. Choose the stage or the person. A new stage needs a reason. If the stage asks for fields, fill them in: they go only to the applications where they are still empty.
4. Press the button.

Each application follows the same rules as when you change it alone. If one can't move, for example because documents are missing, the window says which one and why, and the others still move. The new owner gets one notification for all of them. Changing the owner needs the right to manage applications.

## Common questions

### I don't see Applications in the menu

Your workspace needs the **Product catalog** module, and your role needs access to applications. Ask your admin. Partners can't open applications.

### It says "A lead you can't open"

You may see the application, but not the student's lead. The same goes for "An opportunity you can't open". Ask the owner to share the record with you.

### The program I need isn't in the box

Your admin adds universities, programs and courses in [the catalog](settings/catalog).

### Can one student have two applications?

Yes. Create one for each program.

### Select all says that a filter uses a field that isn't there any more

Somebody deleted the field, or you can't filter by it. Take that filter out and select again. This way you never change more applications than you see.

### Where do the numbers come from?

From a rule you can change. See [application numbers](sales/application-numbering).
