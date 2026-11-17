"""A route that does not exist: one line, and a way back to the dashboard."""
from workpeg.ui import App, Padding, Button, biz_url, navigate

from components import EmptyState


class NotFoundPage(App):

    def go_home(self):
        navigate(biz_url("/"))

    def build(self):
        return Padding(
            EmptyState(
                "compass", "This page does not exist",
                "The address is not one of the operator pages. The dashboard "
                "has a link to every page there is.",
                Button("Back to the dashboard", variant="outline-gray",
                       icon="arrow-left", on_click=self.go_home),
            ),
            all=24,
        )
